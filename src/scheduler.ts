import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { agentPermissions } from "@windline/sdk";
import type { AgentScope, AgentRunEndedEvent, PluginContext, RunStatus } from "@windline/sdk";
import { definition, nextTime, parse, permission, type Definition } from "./commands";

type Job = {
  id: string; session: string; owner: string; definition: string; limits: string;
  status: "active" | "paused" | "completed"; due: number | null; requested: string | null;
};
type Receipt = { id: number; job: string; run: string | null; started: number };
const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();
const view = (row: Job) => ({
  id: row.id, ...JSON.parse(row.definition), status: row.status, nextRunAt: iso(row.due), pending: row.requested,
});

export class Scheduler {
  private db: Database;
  private timer?: ReturnType<typeof setInterval>;
  private ticking?: Promise<void>;
  private stopping = false;

  constructor(private ctx: PluginContext) {
    const path = join(ctx.dataDir, "automations.sqlite");
    this.db = new Database(path, { create: true });
    chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, session TEXT NOT NULL, owner TEXT NOT NULL,
        definition TEXT NOT NULL, limits TEXT NOT NULL, status TEXT NOT NULL,
        due INTEGER, requested TEXT
      );
      DROP INDEX IF EXISTS schedules;
      CREATE INDEX IF NOT EXISTS active_due ON jobs(due,id) WHERE status='active' AND requested IS NULL AND due IS NOT NULL;
      CREATE INDEX IF NOT EXISTS active_requested ON jobs(due,id) WHERE status='active' AND requested IS NOT NULL;
      CREATE INDEX IF NOT EXISTS sessions ON jobs(session,owner);
      CREATE TABLE IF NOT EXISTS history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        reason TEXT NOT NULL, started INTEGER NOT NULL, run TEXT UNIQUE, status TEXT NOT NULL,
        finished INTEGER, error TEXT
      );
      CREATE INDEX IF NOT EXISTS recent ON history(job,id);
      CREATE UNIQUE INDEX IF NOT EXISTS one_active ON history(job) WHERE finished IS NULL;
    `);
  }

  start() {
    this.timer = setInterval(() => {
      if (this.ticking) return;
      this.ticking = this.tick().catch(() => this.ctx.log("Automation processing failed. Will retry."))
        .finally(() => { this.ticking = undefined; });
    }, 1000);
    this.timer.unref();
  }

  async close() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.ticking;
    this.db.close();
  }

  private call<K extends keyof AgentScope>(method: K, ...args: Parameters<NonNullable<AgentScope[K]>>) {
    return this.ctx.scope("agent@1").call(method, ...args) as ReturnType<NonNullable<AgentScope[K]>>;
  }

  private limits() {
    const extra = this.ctx.config.get().allowedPermissions;
    return ["inference.run", ...(Array.isArray(extra) ? extra.filter((x): x is string =>
      typeof x === "string" && /^[\w-]+(?:\.[\w-]+)*$/.test(x) && x !== permission) : [])];
  }

  private async authorize(session: string, owner: string, dispatch = false) {
    const info = await this.call("getSessionOwner", session);
    if (!info.exists || info.ownerUserId !== owner || (dispatch && info.status !== "active"))
      throw new Error("An active session owned by the caller is required.");
    const caller = "plugin:" + this.ctx.name;
    if (!this.ctx.permissions.check({ userId: owner, caller, permission }).allowed)
      throw new Error("Missing " + permission + " permission.");
    const write = agentPermissions.sessionWrite(session);
    if (!this.ctx.permissions.check({ principal: caller, permission: write }).allowed)
      throw new Error("Automations requires write access to the session.");
    if (!this.ctx.permissions.check({ userId: owner, permission: "agent.background.own" }).allowed &&
        !this.ctx.permissions.check({ userId: owner, permission: write }).allowed)
      throw new Error("Background access to this session is required.");
  }

  private active(id: string) {
    return this.db.query<Receipt, [string]>("SELECT * FROM history WHERE job=? AND finished IS NULL").get(id);
  }

  async execute(session: string, owner: string, input: unknown, signal?: AbortSignal) {
    const command = parse(input);
    const { action, id } = command;
    await this.authorize(session, owner);
    if (this.stopping || signal?.aborted) throw new Error("Automation request cancelled.");
    const now = Date.now();
    const config = this.ctx.config.get();
    const result = this.db.transaction(() => {
      const rows = this.db.query<Job, [string, string]>("SELECT * FROM jobs WHERE session=? AND owner=?").all(session, owner);
      if (action === "list") return rows.map(view);
      const row = rows.find(item => item.id === id);
      if (action === "create" || action === "update") {
        if (action === "create" && rows.length >= Number(config.maxPerSession ?? 25)) throw new Error("Session limit reached.");
        if (action === "update" && !row) throw new Error("Automation not found.");
        const { job, next } = definition(command, String(config.timezone ?? "UTC"), now);
        const values = [JSON.stringify(job), JSON.stringify(this.limits()), next] as const;
        const key = row?.id ?? crypto.randomUUID();
        if (row) {
          this.db.run(`UPDATE jobs SET definition=?, limits=?, due=?, requested=NULL,
            status=CASE WHEN status='paused' THEN 'paused' ELSE 'active' END WHERE id=?`, [...values, key]);
        } else {
          this.db.run("INSERT INTO jobs (definition,limits,due,id,session,owner,status) VALUES (?,?,?,?,?,?,'active')",
            [...values, key, session, owner]);
        }
        return view(this.db.query<Job, [string]>("SELECT * FROM jobs WHERE id=?").get(key)!);
      }
      if (!row) throw new Error("Automation not found.");
      if (action === "get") return view(row);
      if (action === "history") return this.db.query(
        "SELECT reason,started,run AS runId,status,finished,error FROM history WHERE job=? ORDER BY id DESC LIMIT 50"
      ).all(row.id);
      const active = this.active(row.id);
      if (action === "delete") {
        if (active) throw new Error("Cancel the active run before deleting.");
        this.db.run("DELETE FROM jobs WHERE id=?", [row.id]);
        return { deleted: true };
      }
      if (action === "cancel") {
        if (active && !active.run) throw new Error("Dispatch in progress. Retry shortly.");
        if (active?.run) return { cancelRun: active.run };
        if (!row.requested) throw new Error("No pending or active run.");
        row.requested = null;
      }
      if (action === "run") {
        if (row.status !== "active" || active || row.requested || config.enabled === false)
          throw new Error("Automation must be active and idle.");
        row.requested = "manual";
      }
      if (action === "pause") {
        if (row.status !== "active") throw new Error("Automation is not active.");
        row.status = "paused";
        row.requested = null;
        row.due = null;
      }
      if (action === "resume") {
        if (row.status !== "paused") throw new Error("Automation is not paused.");
        row.due = nextTime(JSON.parse(row.definition), now);
        if (row.due !== null && row.due <= now) throw new Error("Update the expired schedule first.");
        row.status = "active";
      }
      this.db.run("UPDATE jobs SET status=?,due=?,requested=? WHERE id=?", [row.status, row.due, row.requested, row.id]);
      return view(row);
    }).immediate();
    if ("cancelRun" in result) return this.call("cancelRun", session, result.cancelRun);
    return result;
  }

  removeSession(sessionId: string) {
    if (!this.stopping) this.db.run("DELETE FROM jobs WHERE session=?", [sessionId]);
  }

  ended(event: AgentRunEndedEvent) {
    if (this.stopping) return;
    this.db.run("UPDATE history SET status=?,finished=?,error=? WHERE run=? AND finished IS NULL",
      [event.outcome, Date.now(), event.errorCode ?? null, event.runId]);
    if (event.kind !== "turn" || event.untrusted || event.backgroundOwnerUserId || event.caller === "plugin:" + this.ctx.name ||
        event.outcome === "cancelled" || this.ctx.config.get().enabled === false) return;
    this.db.run(`UPDATE jobs SET requested='event' WHERE session=? AND owner=? AND status='active'
      AND requested IS NULL AND json_extract(definition,'$.event')=?
      AND NOT EXISTS(SELECT 1 FROM history WHERE job=jobs.id AND finished IS NULL)`,
      [event.sessionId, event.ownerUserId, "turn_" + event.outcome]);
  }

  private finish(id: number, status: RunStatus | "unknown", error?: string) {
    this.db.run("UPDATE history SET status=?,finished=?,error=? WHERE id=? AND finished IS NULL",
      [status, Date.now(), error ?? null, id]);
  }

  private async reconcile(now: number) {
    // RunEnded can race receipt persistence or be missed while the plugin is offline.
    const unfinished = this.db.query<Receipt, []>("SELECT * FROM history WHERE finished IS NULL").all();
    for (const item of unfinished) {
      if (this.stopping) return;
      if (!item.run) {
        if (now - item.started > 60_000) this.finish(item.id, "unknown", "missing_receipt");
        continue;
      }
      try {
        const record = await this.call("getRun", item.run);
        if (!record) this.finish(item.id, "unknown", "missing_run");
        else if (record.outcome) this.finish(item.id, record.outcome, record.errorCode);
      } catch { /* Do not start overlapping work if Agent is temporarily unavailable. */ }
    }
  }

  private claim(id: string, now: number) {
    // Consume the occurrence before Agent dispatch. Never replay an uncertain delivery.
    return this.db.transaction(() => {
      const row = this.db.query<Job, [string, number]>(`SELECT * FROM jobs WHERE id=? AND status='active'
        AND (requested IS NOT NULL OR due<=?)`).get(id, now);
      if (!row) return;
      const job: Definition = JSON.parse(row.definition);
      const scheduled = row.due !== null && row.due <= now;
      const next = scheduled ? (job.cron ? nextTime(job, now) : null) : row.due;
      const status = scheduled && !job.cron ? "completed" : "active";
      this.db.run("UPDATE jobs SET due=?,status=?,requested=NULL WHERE id=?", [next, status, id]);
      const reason = scheduled ? "scheduled" : row.requested;
      const skip = !!this.active(id);
      const receipt = this.db.run("INSERT INTO history(job,reason,started,status,finished) VALUES (?,?,?,?,?)",
        [id, reason, now, skip ? "skipped" : "dispatching", skip ? now : null]);
      this.db.run(`DELETE FROM history WHERE job=? AND finished IS NOT NULL
        AND id NOT IN (SELECT id FROM history WHERE job=? ORDER BY id DESC LIMIT 50)`, [id, id]);
      if (!skip) return { row, job, historyId: Number(receipt.lastInsertRowid) };
    }).immediate();
  }

  async tick(now = Date.now()) {
    await this.reconcile(now);
    if (this.stopping || this.ctx.config.get().enabled === false) return;
    const due = this.db.query<{ id: string }, [number]>(`SELECT id FROM (
        SELECT id, due FROM (
          SELECT id, due FROM jobs WHERE status='active' AND requested IS NOT NULL ORDER BY due, id LIMIT 32
        )
        UNION ALL
        SELECT id, due FROM (
          SELECT id, due FROM jobs WHERE status='active' AND requested IS NULL AND due IS NOT NULL AND due<=? ORDER BY due, id LIMIT 32
        )
      ) ORDER BY due, id LIMIT 32`).all(now);
    for (const { id } of due) {
      if (this.stopping || this.ctx.config.get().enabled === false) break;
      const claimed = this.claim(id, now);
      if (!claimed) continue;
      const { row, job, historyId } = claimed;
      try {
        await this.authorize(row.session, row.owner, true);
        if (this.stopping || this.ctx.config.get().enabled === false) throw new Error();
        if (job.prompt && !this.ctx.permissions.check({
          userId: row.owner, caller: "plugin:" + this.ctx.name, permission: "inference.run",
        }).allowed) {
          this.finish(historyId, "failed", "inference_denied");
          continue;
        }
        const saved: string[] = JSON.parse(row.limits);
        const params = {
          sessionId: row.session, untrusted: true, delivery: job.delivery,
          backgroundContext: {
            backgroundId: id, grantId: String(historyId), backgroundOwnerUserId: row.owner,
            allowedPermissions: this.limits().filter(node => saved.includes(node)),
          },
        };
        let receipt;
        if (job.toolName) {
          receipt = await this.call("runToolInSession", { ...params, toolName: job.toolName, input: job.input ?? {} });
        } else if (job.delivery === "interrupt") {
          receipt = await this.call("sendInterruption", {
            sessionId: row.session, backgroundContext: params.backgroundContext, title: job.name, content: job.prompt!,
          });
        } else {
          receipt = await this.call("sendMessage", { ...params, kind: "internal", parts: [{ type: "text", text: job.prompt! }] });
        }
        this.db.run("UPDATE history SET run=?,status=? WHERE id=? AND finished IS NULL",
          [receipt.runId, receipt.queued ? "queued" : "running", historyId]);
      } catch {
        this.finish(historyId, "failed", "dispatch_failed");
      }
    }
  }
}
