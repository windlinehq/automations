import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunEndedEvent, PluginContext, SendMessageInput } from "@windline/sdk";
import { definition, parse } from "../src/commands";
import { Scheduler } from "../src/scheduler";

const manual = { action: "create", name: "Check", prompt: "Check the build", event: "manual" };
const when = Date.now() + 7 * 86400000;

test("cron uses the saved time zone across daylight saving changes", () => {
  const schedule = { action: "create", name: "Daily", cron: "0 9 * * *", prompt: "Brief" };
  for (const [month, hour] of [["01", "14"], ["06", "13"]]) {
    const date = "2030-" + month + "-10T";
    const { next } = definition(parse(schedule), "America/New_York", Date.parse(date + "12:00Z"));
    expect(next).toBe(Date.parse(date + hour + ":00Z"));
  }
});

test("rejects ambiguous or malformed schedules and cross-session input", () => {
  for (const command of [
    { ...manual, at: "2030-01-01T12:00Z" }, { ...manual, sessionId: "other" },
    { ...manual, toolName: "command" }, { ...manual, timezone: "UTC" },
    { action: "list", id: "unexpected" }, { action: "create", name: "No task", cron: "* * * * *" },
    ...["2030-02-30T00:00Z", "2030-02-15T00:00", "1999-01-01T12:00Z"].map(at =>
      ({ action: "create", name: "Once", prompt: "Go", at })),
    ...["* * * * * *", "61 25 * * *", "nonsense"].map(cron =>
      ({ action: "create", name: "Once", prompt: "Go", cron })),
  ]) expect(() => definition(parse(command), "UTC", Date.parse("2030-01-01T12:30:00Z"))).toThrow();
});

async function fixture() {
  const dir = await mkdtempDisposable(join(tmpdir(), "automations-"));
  const deliveries: SendMessageInput[] = [];
  const config = { enabled: true, maxPerSession: 2, allowedPermissions: ["files.read"] };
  const access = { ownerUserId: "owner", allowed: true, status: "active" };
  const cancellations: string[] = [];
  const ctx = {
    name: "windline-automations", dataDir: dir.path,
    config: { get: () => config },
    permissions: { check: () => ({ allowed: access.allowed }) },
    scope: () => ({
      async call(method: string, arg: any, second: string) {
        if (method === "getSessionOwner") return { exists: true, ...access };
        if (method === "getRun") return { status: "running" };
        if (method === "cancelRun") { cancellations.push(second); return { cancelled: true }; }
        if (method !== "sendMessage" && method !== "runToolInSession") throw new Error(method);
        deliveries.push(arg);
        return { runId: "run-" + deliveries.length, queued: true };
      },
    }),
  } as unknown as PluginContext;
  const first = new Scheduler(ctx);
  const second = new Scheduler(ctx);
  const run = (command: unknown) => first.execute("chat", "owner", command);
  const event: AgentRunEndedEvent = {
    runId: "run-1", sessionId: "chat", ownerUserId: "owner", caller: "plugin:windline-automations",
    kind: "turn", outcome: "completed", backgroundOwnerUserId: "owner", endedAt: new Date().toISOString(),
  };
  return { first, second, run, access, config, deliveries, event, cancellations,
    async [Symbol.asyncDispose]() { await first.close(); await second.close(); await dir[Symbol.asyncDispose](); },
  };
}

test("stored schedules are claimed once across workers and history survives cancellation", async () => {
  await using f = await fixture();
  const { id } = await f.run({ action: "create", name: "Once", prompt: "Hello", at: new Date(when).toISOString() });
  await f.first.tick(when - 1);
  expect(f.deliveries).toHaveLength(0);
  await Promise.all([f.first.tick(when), f.second.tick(when)]);
  expect(f.deliveries).toHaveLength(1);
  expect(f.deliveries[0]).toMatchObject({ sessionId: "chat", delivery: "queue", kind: "internal", untrusted: true });
  expect(await f.run({ action: "get", id })).toMatchObject({ status: "completed", nextRunAt: null });
  await f.run({ action: "cancel", id });
  expect(f.cancellations).toEqual(["run-1"]);
  f.first.ended({ ...f.event, outcome: "cancelled" });
  expect(await f.run({ action: "history", id })).toMatchObject([{ status: "cancelled", runId: "run-1" }]);
  await f.second.tick(when + 10000);
  expect(f.deliveries).toHaveLength(1);
  await f.run({ action: "delete", id });
  expect(await f.run({ action: "list" })).toEqual([]);
});

test("pause, resume, update, disabled delivery and the saved permission ceiling", async () => {
  await using f = await fixture();
  const { id } = await f.run(manual);
  await f.run({ action: "pause", id });
  await expect(f.run({ action: "run", id })).rejects.toThrow();
  await f.run({ action: "update", id, name: "Tool", toolName: "read", input: { path: "README" }, event: "manual", delivery: "interrupt" });
  await f.run({ action: "resume", id });
  await f.run({ action: "run", id });
  f.config.enabled = false;
  await f.first.tick();
  expect(f.deliveries).toHaveLength(0);
  f.config.enabled = true;
  f.config.allowedPermissions = ["shell.exec"];
  await f.first.tick();
  expect(f.deliveries[0]).toMatchObject({
    toolName: "read", input: { path: "README" }, delivery: "interrupt",
    backgroundContext: { backgroundOwnerUserId: "owner", allowedPermissions: ["inference.run"] },
  });
  await expect(f.run({ action: "delete", id })).rejects.toThrow();
});

test("denies non-owners and cross-session edits and rechecks permission before firing", async () => {
  await using f = await fixture();
  const { id } = await f.run(manual);
  await expect(f.first.execute("chat", "other", manual)).rejects.toThrow();
  await expect(f.first.execute("other", "owner", { action: "delete", id })).rejects.toThrow();
  await f.run({ action: "run", id });
  f.access.allowed = false;
  await f.second.tick();
  expect(f.deliveries).toHaveLength(0);
  f.access.allowed = true;
  expect(await f.run({ action: "history", id })).toMatchObject([{ status: "failed" }]);
});

test("session events do not cascade from background or untrusted turns", async () => {
  await using f = await fixture();
  await f.run({ ...manual, event: "turn_completed" });
  const event = { ...f.event, backgroundOwnerUserId: undefined, caller: "plugin:ui" };
  f.first.ended({ ...event, sessionId: "other" });
  f.first.ended({ ...event, untrusted: true });
  f.first.ended(f.event);
  await f.first.tick();
  expect(f.deliveries).toHaveLength(0);
  f.first.ended(event);
  await f.first.tick();
  f.first.ended(f.event);
  await f.first.tick();
  expect(f.deliveries).toHaveLength(1);
});

test("missed cron occurrences coalesce and overlapping runs are skipped", async () => {
  await using f = await fixture();
  const { id } = await f.run({ action: "create", name: "Daily", prompt: "Brief", cron: "0 9 * * *" });
  await f.first.tick(when);
  await f.first.tick(when + 86400000);
  expect(f.deliveries).toHaveLength(1);
  expect(await f.run({ action: "history", id })).toMatchObject([{ status: "skipped" }, { status: "queued" }]);
});

test("orders mixed manual, event, due, due-and-requested, and future-requested jobs without duplication", async () => {
  await using f = await fixture();
  f.config.maxPerSession = 20;
  await f.run({ ...manual, name: "Idle manual" });
  const pausedEvent = await f.run({ ...manual, name: "Paused event", event: "turn_completed" });
  await f.run({ action: "pause", id: pausedEvent.id });
  const reqManual = await f.run({ ...manual, name: "Manual run" });
  await f.run({ action: "run", id: reqManual.id });
  const reqEvent = await f.run({ ...manual, name: "Event run", event: "turn_completed" });
  f.first.ended({ ...f.event, backgroundOwnerUserId: undefined, caller: "plugin:ui" });
  const dueEarly = await f.run({ action: "create", name: "Due early", prompt: "Early", at: new Date(when).toISOString() });
  const dueAndReq = await f.run({ action: "create", name: "Due and requested", prompt: "Both", at: new Date(when + 1000).toISOString() });
  await f.run({ action: "run", id: dueAndReq.id });
  const dueLate = await f.run({ action: "create", name: "Due late", prompt: "Late", at: new Date(when + 2000).toISOString() });
  const futureReq = await f.run({ action: "create", name: "Future requested", prompt: "Future", at: new Date(when + 10000).toISOString() });
  await f.run({ action: "run", id: futureReq.id });
  await f.run({ action: "create", name: "Future idle", prompt: "Later", at: new Date(when + 20000).toISOString() });

  await f.first.tick(when + 2000);
  const delivered = f.deliveries.map(d => d.backgroundContext?.backgroundId);
  expect(delivered).toEqual([
    ...[reqManual.id, reqEvent.id].sort(),
    dueEarly.id,
    dueAndReq.id,
    dueLate.id,
    futureReq.id,
  ]);
  expect(await f.run({ action: "get", id: dueAndReq.id })).toMatchObject({ status: "completed", nextRunAt: null, pending: null });
  expect(await f.run({ action: "history", id: dueAndReq.id })).toMatchObject([{ reason: "scheduled", status: "queued" }]);
  expect(await f.run({ action: "get", id: futureReq.id })).toMatchObject({
    status: "active", nextRunAt: new Date(when + 10000).toISOString(), pending: null,
  });
  expect(await f.run({ action: "history", id: futureReq.id })).toMatchObject([{ reason: "manual", status: "queued" }]);

  await f.first.tick(when + 2000);
  expect(f.deliveries).toHaveLength(6);
});

test("enforces the 32-job batch boundary across mixed requested and due jobs", async () => {
  await using f = await fixture();
  f.config.maxPerSession = 100;
  const reqManualIds: string[] = [];
  const dueOnlyIds: string[] = [];
  const dueAndReqIds: string[] = [];
  const futureReqIds: string[] = [];

  for (let i = 0; i < 5; i++) {
    await f.run({ ...manual, name: `Idle manual ${i}` });
    await f.run({ action: "create", name: `Idle future ${i}`, prompt: "Later", at: new Date(when + 200000 + i * 1000).toISOString() });
    const req = await f.run({ ...manual, name: `Req manual ${i}` });
    await f.run({ action: "run", id: req.id });
    reqManualIds.push(req.id);
  }
  for (let i = 0; i < 20; i++) {
    const job = await f.run({ action: "create", name: `Due ${i}`, prompt: `Due ${i}`, at: new Date(when + i * 1000).toISOString() });
    dueOnlyIds.push(job.id);
  }
  for (let i = 0; i < 10; i++) {
    const job = await f.run({ action: "create", name: `Both ${i}`, prompt: `Both ${i}`, at: new Date(when + (20 + i) * 1000).toISOString() });
    await f.run({ action: "run", id: job.id });
    dueAndReqIds.push(job.id);
  }
  for (let i = 0; i < 5; i++) {
    const job = await f.run({ action: "create", name: `Future req ${i}`, prompt: `Future ${i}`, at: new Date(when + (100 + i) * 1000).toISOString() });
    await f.run({ action: "run", id: job.id });
    futureReqIds.push(job.id);
  }

  const now = when + 50000;
  const expected = [...reqManualIds.sort(), ...dueOnlyIds, ...dueAndReqIds, ...futureReqIds];
  await f.first.tick(now);
  expect(f.deliveries.map(d => d.backgroundContext?.backgroundId)).toEqual(expected.slice(0, 32));
  await f.first.tick(now);
  expect(f.deliveries.map(d => d.backgroundContext?.backgroundId)).toEqual(expected);
  await f.first.tick(now);
  expect(f.deliveries).toHaveLength(40);
});

test("migrates existing databases from the legacy schedules index to partial due indexes", async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), "automations-legacy-"));
  const dbPath = join(dir.path, "automations.sqlite");
  {
    const legacy = new Database(dbPath, { create: true });
    legacy.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY, session TEXT NOT NULL, owner TEXT NOT NULL,
        definition TEXT NOT NULL, limits TEXT NOT NULL, status TEXT NOT NULL,
        due INTEGER, requested TEXT
      );
      CREATE INDEX schedules ON jobs(status,due);
      CREATE INDEX sessions ON jobs(session,owner);
    `);
    const ins = legacy.prepare("INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?)");
    ins.run("legacy-req", "chat", "owner", JSON.stringify({ name: "Req", event: "manual", prompt: "Req", delivery: "queue" }), '["inference.run"]', "active", null, "manual");
    ins.run("legacy-due", "chat", "owner", JSON.stringify({ name: "Due", at: new Date(when).toISOString(), prompt: "Due", delivery: "queue" }), '["inference.run"]', "active", when, null);
    ins.run("legacy-fut", "chat", "owner", JSON.stringify({ name: "Fut", at: new Date(when + 60000).toISOString(), prompt: "Fut", delivery: "queue" }), '["inference.run"]', "active", when + 60000, null);
    legacy.close();
  }
  const deliveries: SendMessageInput[] = [];
  const ctx = {
    name: "windline-automations", dataDir: dir.path,
    config: { get: () => ({ enabled: true, maxPerSession: 25, allowedPermissions: [] }) },
    permissions: { check: () => ({ allowed: true }) },
    scope: () => ({
      async call(method: string, arg: any) {
        if (method === "getSessionOwner") return { exists: true, ownerUserId: "owner", status: "active" };
        if (method === "getRun") return { status: "running" };
        deliveries.push(arg);
        return { runId: "run-" + deliveries.length, queued: true };
      },
    }),
  } as unknown as PluginContext;
  const scheduler = new Scheduler(ctx);
  try {
    const check = new Database(dbPath, { readonly: true });
    const names = (check.query("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='jobs' AND sql IS NOT NULL").all() as { name: string }[])
      .map(r => r.name).sort();
    check.close();
    expect(names).toEqual(["active_due", "active_requested", "sessions"]);

    await scheduler.tick(when);
    expect(deliveries.map(d => d.backgroundContext?.backgroundId)).toEqual(["legacy-req", "legacy-due"]);
  } finally {
    await scheduler.close();
  }
});
