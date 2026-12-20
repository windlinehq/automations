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
