import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtempDisposable, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPluginCliHost, startCore } from "@windline/core";
import type { AgentScope, InferenceRunRequest, InferenceScopeProvider, PluginContext, PluginDefinition, ToolResult } from "@windline/sdk";

test.each(["queue", "interrupt"])("a trusted Agent turn schedules delivery in %s mode in the same session through Core", async delivery => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "windline-schedule-"));
  const home = tmp.path;
  const plugins = join(home, "plugins");
  const fixture = join(plugins, "fixture");
  await mkdir(fixture, { recursive: true });
  await symlink(resolve(import.meta.dir, ".."), join(plugins, "windline-automations"));
  await symlink(resolve(import.meta.dir, "../../agent"), join(plugins, "windline-agent"));
  await writeFile(join(fixture, "windline.json"), JSON.stringify({
    name: "fixture", entry: "index.js", provides: ["inference@1"], want: ["agent@1", "tools@1"],
  }));
  const created = Promise.withResolvers<ToolResult>();
  const delivered = Promise.withResolvers<InferenceRunRequest>();
  let calls = 0;
  const inference: InferenceScopeProvider = {
    getCapabilities: () => ({
      provider: "fixture", label: "Fixture", supportsTools: true, supportsStreaming: true,
      supportsStructuredOutput: false, supportsImages: false, canDisableNativeTools: true,
      nativeToolsDisabled: true, unmediatedNativeTools: [], triggersOwnCompaction: false,
      exposesCompactionBoundary: false,
    }),
    listModels: () => [{ provider: "fixture", id: "model", label: "model", supportsTools: true }],
    async run(_, request, options) {
      if (++calls === 1) {
        created.resolve(await options!.tools!.call("schedule", "automation", {
          action: "create", name: "Reminder", delivery, at: new Date(Date.now() + 500).toISOString(), prompt: "Review the release.",
        }, options!.signal!));
      } else {
        delivered.resolve(request);
      }
      return { reason: "stop", text: "done" };
    },
  };
  let ctx!: PluginContext;
  const entry = join(fixture, "index.js");
  await writeFile(entry, "export default {};");
  Object.assign((await import(entry)).default, {
    init(context) { ctx = context; },
    scopes: { "inference@1": inference },
  } satisfies PluginDefinition);
  const core = await startCore({ home, log() {} });
  try {
    expect(core.rejected).toEqual([]);
    const p = core.permissions;
    p.attachPrincipal("plugin:windline-agent", "root");
    const service = p.createUser("automation-service");
    p.attachPrincipal("plugin:windline-automations", service.id);
    for (const node of ["agent.background.execute", "agent.sessions.*", "automations.manage", "inference.run"]) {
      p.grantUserPermission(service.id, node);
    }
    const owner = p.createUser("owner");
    for (const node of ["agent.projects.write", "agent.projects.read", "agent.sessions.create",
      "agent.background.own", "automations.manage", "inference.run"]) {
      p.grantUserPermission(owner.id, node);
    }
    const { token } = core.tokens.mint({ userId: owner.id });
    const { delegation } = ctx.tokens.signDelegation({ token, plugin: "windline-agent" });
    const call = <K extends keyof AgentScope>(method: K, ...args: Parameters<NonNullable<AgentScope[K]>>) =>
      ctx.scope("agent@1").call(method, ...args) as ReturnType<NonNullable<AgentScope[K]>>;
    const project = await call("createProject", { name: "Test", workspaceDir: home, delegation });
    const { id: sessionId } = await call("createSession", {
      projectId: project.id, model: { provider: "fixture", model: "model" }, approvalMode: "bypass", delegation,
    });
    const spoof = await ctx.scopes.call("tools@1", "windline-automations", "invokeTool", {
      sessionId, name: "automation", input: { action: "list" }, callId: "x", ownerInitiated: true, ownerUserId: owner.id, runId: "x",
    });
    expect(spoof).toMatchObject({ errorCode: "TOOL_PERMISSION_DENIED" });
    await call("sendMessage", {
      sessionId, parts: [{ type: "text", text: "Remind me." }], delegation,
    }, { onDelta(delta) {
      if (delta.type === "finish" && delta.outcome !== "completed") created.reject(new Error(JSON.stringify(delta)));
    } });
    const result = await created.promise;
    expect(result.isError, JSON.stringify(result)).toBeUndefined();
    const part = result.content[0];
    if (part?.type !== "text") throw new Error("Expected text");
    const job = JSON.parse(part.text);
    const wake = await delivered.promise;
    expect(wake.handoff?.sessionId).toBe(sessionId);
    expect(JSON.stringify(wake.handoff?.entries.at(-1))).toContain("Review the release.");
    if (!wake.runId) throw new Error("Missing run ID");
    expect(await call("getRun", wake.runId, { delegation })).toMatchObject({
      backgroundId: job.id, backgroundOwnerUserId: owner.id, caller: "plugin:windline-automations", untrusted: true,
    });
    const db = new Database(join(home, "data/windline-automations/automations.sqlite"), { readonly: true });
    try {
      for (let i = 0; i < 100 && !db.query("SELECT 1 FROM history WHERE finished IS NOT NULL").get(); i++)
        await Bun.sleep(20);
      expect(db.query("SELECT status,run FROM history").get()).toEqual({ status: "completed", run: wake.runId });
      const messages = await call("getSessionMessages", sessionId, { delegation });
      const reminder = messages.find(message => message.runId === wake.runId && message.kind === "internal");
      expect(reminder?.untrusted).toBe(true);
      expect(reminder?.interruption).toEqual(delivery === "interrupt"
        ? { title: "Reminder", content: "Review the release." } : undefined);
      expect(calls).toBe(2);
      await call("deleteSession", sessionId, { delegation });
      expect(db.query("SELECT id FROM jobs").all()).toEqual([]);
      expect(db.query("SELECT id FROM history").all()).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    await core.stop();
  }
}, 10000);

test("cliInvocation does not start a second scheduler or claim due jobs, while preserving CLI management and session cleanup", async () => {
  await using tmp = await mkdtempDisposable(join(tmpdir(), "windline-auto-cli-"));
  const home = tmp.path;
  const plugins = join(home, "plugins");
  const fixture = join(plugins, "fixture");
  await mkdir(fixture, { recursive: true });
  await symlink(resolve(import.meta.dir, ".."), join(plugins, "windline-automations"));
  await symlink(resolve(import.meta.dir, "../../agent"), join(plugins, "windline-agent"));
  await writeFile(join(fixture, "windline.json"), JSON.stringify({
    name: "fixture", entry: "index.js", provides: ["inference@1"], want: ["agent@1", "tools@1"],
  }));

  let inferenceCalls = 0;
  const delivered = Promise.withResolvers<InferenceRunRequest>();
  const inference: InferenceScopeProvider = {
    getCapabilities: () => ({
      provider: "fixture", label: "Fixture", supportsTools: true, supportsStreaming: true,
      supportsStructuredOutput: false, supportsImages: false, canDisableNativeTools: true,
      nativeToolsDisabled: true, unmediatedNativeTools: [], triggersOwnCompaction: false,
      exposesCompactionBoundary: false,
    }),
    listModels: () => [{ provider: "fixture", id: "model", label: "model", supportsTools: true }],
    async run(_, request) {
      inferenceCalls++;
      delivered.resolve(request);
      return { reason: "stop", text: "done" };
    },
  };
  let ctx!: PluginContext;
  const entry = join(fixture, "index.js");
  await writeFile(entry, "export default {};");
  Object.assign((await import(entry)).default, {
    init(context) { ctx = context; },
    scopes: { "inference@1": inference },
  } satisfies PluginDefinition);

  const call = <K extends keyof AgentScope>(method: K, ...args: Parameters<NonNullable<AgentScope[K]>>) =>
    ctx.scope("agent@1").call(method, ...args) as ReturnType<NonNullable<AgentScope[K]>>;
  const dbPath = join(home, "data/windline-automations/automations.sqlite");
  let sessionId!: string;
  let cleanupSessionId!: string;
  let jobId!: string;

  // 1. CLI invocation: manage jobs & keep Core open past the 1s tick interval without claiming jobs.
  const cliCore = await startCore({ home, log() {}, cliInvocation: true });
  try {
    expect(cliCore.rejected).toEqual([]);
    const p = cliCore.permissions;
    p.attachPrincipal("plugin:windline-agent", "root");
    const service = p.createUser("automation-service");
    p.attachPrincipal("plugin:windline-automations", service.id);
    for (const node of ["agent.background.execute", "agent.sessions.*", "automations.manage", "inference.run"]) {
      p.grantUserPermission(service.id, node);
    }
    const rootToken = cliCore.getRootCliToken();
    const { delegation } = ctx.tokens.signDelegation({ token: rootToken, plugin: "windline-agent" });
    const project = await call("createProject", { name: "Test", workspaceDir: home, delegation });
    sessionId = (await call("createSession", {
      projectId: project.id, model: { provider: "fixture", model: "model" }, approvalMode: "bypass", delegation,
    })).id;
    cleanupSessionId = (await call("createSession", {
      projectId: project.id, model: { provider: "fixture", model: "model" }, approvalMode: "bypass", delegation,
    })).id;

    const out: string[] = [];
    const err: string[] = [];
    const cli = createPluginCliHost({
      interactive: false,
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    });
    expect(await cliCore.runPlugin("windline-automations", [
      "create", sessionId, "--name", "Pending CLI job", "--event", "manual", "--prompt", "Run from runtime.", "--json",
    ], cli)).toBe(0);
    jobId = JSON.parse(out.at(-1)!).id;
    expect(await cliCore.runPlugin("windline-automations", ["run", sessionId, jobId, "--json"], cli)).toBe(0);
    expect(JSON.parse(out.at(-1)!).pending).toBe("manual");

    // Wait past the 1000ms scheduler interval while the CLI Core remains open.
    await Bun.sleep(1300);
    expect(inferenceCalls).toBe(0);
    const db = new Database(dbPath, { readonly: true });
    try {
      expect(db.query("SELECT id FROM history").all()).toEqual([]);
      expect(db.query("SELECT requested FROM jobs WHERE id=?").get(jobId)).toEqual({ requested: "manual" });
    } finally {
      db.close();
    }

    // Session deletion during CLI invocation still cleans up jobs in automations.sqlite.
    expect(await cliCore.runPlugin("windline-automations", [
      "create", cleanupSessionId, "--name", "Ephemeral", "--event", "manual", "--prompt", "Cleanup.", "--json",
    ], cli)).toBe(0);
    await call("deleteSession", cleanupSessionId, { delegation });
    const dbAfterDelete = new Database(dbPath, { readonly: true });
    try {
      expect(dbAfterDelete.query("SELECT id FROM jobs WHERE session=?").all(cleanupSessionId)).toEqual([]);
    } finally {
      dbAfterDelete.close();
    }
    expect(err).toEqual([]);
  } finally {
    await cliCore.stop();
  }

  // 2. Actual runtime start claims and delivers the pending job.
  const runtimeCore = await startCore({ home, log() {} });
  try {
    expect(runtimeCore.rejected).toEqual([]);
    const wake = await delivered.promise;
    expect(wake.handoff?.sessionId).toBe(sessionId);
    expect(inferenceCalls).toBe(1);
    const db = new Database(dbPath, { readonly: true });
    try {
      for (let i = 0; i < 100 && !db.query("SELECT 1 FROM history WHERE finished IS NOT NULL").get(); i++)
        await Bun.sleep(20);
      expect(db.query("SELECT job,status FROM history").get()).toEqual({ job: jobId, status: "completed" });
    } finally {
      db.close();
    }
  } finally {
    await runtimeCore.stop();
  }
}, 15000);
