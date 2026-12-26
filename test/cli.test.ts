import { expect, test } from "bun:test";
import { mkdir, mkdtempDisposable, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPluginCliHost, startCore } from "@windline/core";
import { PromptCancelled } from "../../core/src/cli-prompts";
import type { CliPrompts, PluginContext, PluginRunInvocation } from "@windline/sdk";
import { runAutomationsCli } from "../src/cli";

test("automations CLI supports structured commands, legacy JSON syntax, help, and interactive menu", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  const calls: Array<{ session: string; user: string; command: unknown }> = [];
  const execute = async (session: string, user: string, command: unknown) => {
    calls.push({ session, user, command });
    if ((command as { action: string }).action === "list") {
      return [{ id: "auto_1", name: "Daily", status: "active", nextRunAt: "2030-01-01T09:00:00Z" }];
    }
    return { ok: true };
  };

  const plain = createPluginCliHost({ interactive: false, io });
  const invoke = (args: string[], cli = plain): PluginRunInvocation => ({
    args, userId: "root", token: "tok", context: { name: "windline-automations" } as PluginContext, cli,
  });

  // Legacy raw JSON invocation stays intact
  expect(await runAutomationsCli(invoke(["sess_1", '{"action":"list"}']), execute)).toBe(0);
  expect(JSON.parse(out.at(-1)!)[0].id).toBe("auto_1");

  const terminal = { ...plain, ui: { ...plain.ui, color: true } };
  const history = [{ runId: "run_1", status: "completed", started: 1000, finished: 3000 }];
  expect(await runAutomationsCli(invoke(["history", "sess_1", "auto_1"], terminal), async () => history)).toBe(0);
  expect(out.at(-1)).toContain("1970-01-01T00:00:01.000Z");
  expect(out.at(-1)).toContain("1970-01-01T00:00:03.000Z");
  expect(await runAutomationsCli(invoke(["history", "sess_1", "auto_1", "--json"], terminal), async () => history)).toBe(0);
  expect(JSON.parse(out.at(-1)!)).toEqual(history);

  // Structured create command
  expect(await runAutomationsCli(invoke([
    "create", "sess_1", "--name", "Daily", "--cron", "0 9 * * *", "--prompt", "Brief", "--json",
  ]), execute)).toBe(0);
  expect(calls.at(-1)?.command).toEqual({
    action: "create", name: "Daily", cron: "0 9 * * *", prompt: "Brief",
  });

  // Non-TTY empty args exits 2
  expect(await runAutomationsCli(invoke([]), execute)).toBe(2);

  // Interactive menu + delete confirmation (declined then confirmed)
  const answers: (string | boolean)[] = ["delete", "sess_1", "auto_1", false, "delete", "sess_1", "auto_1", true];
  const prompts: CliPrompts = {
    async select(_message, options) {
      const next = String(answers.shift());
      expect(options.map((o) => String(o.value))).toContain(next);
      return next as never;
    },
    async multiselect() { return []; },
    async text() { return String(answers.shift()); },
    async password() { return ""; },
    async confirm() { return answers.shift() === true; },
  };
  const interactive = createPluginCliHost({ interactive: true, io, prompts });
  expect(await runAutomationsCli(invoke(["--help"], interactive), execute)).toBe(0);
  expect(out.at(-1)).toContain("Windline Automations  windline plugin automations <command> [options]");

  expect(await runAutomationsCli(invoke([], interactive), execute)).toBe(0);
  expect(calls.some((call) => (call.command as { action: string }).action === "delete")).toBe(false);

  expect(await runAutomationsCli(invoke([], interactive), execute)).toBe(0);
  expect(calls.at(-1)?.command).toEqual({ action: "delete", id: "auto_1" });
  expect(answers).toHaveLength(0);
});

test("Automations setup confirms a revision-checked edit and preserves the permission ceiling", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "windline-automations-setup-"));
  const home = temp.path;
  const plugins = join(home, "plugins");
  await mkdir(plugins);
  await symlink(resolve(import.meta.dir, ".."), join(plugins, "windline-automations"));
  await symlink(resolve(import.meta.dir, "../../agent"), join(plugins, "windline-agent"));
  const path = join(home, "config.toml");
  const original = '[windline-automations]\nenabled = false\nallowedPermissions = ["fixture.read"]\n';
  await writeFile(path, original);
  const core = await startCore({ home, cliInvocation: true, log() {} });
  try {
    expect(core.rejected).toEqual([]);
    const output: string[] = [];
    const io = { out: (line: string) => output.push(line), err: (line: string) => output.push(line) };
    const answers: string[] = [];
    let confirm: () => Promise<boolean> = async () => false;
    const unexpected = async () => { throw new Error("Unexpected prompt"); };
    const prompts: CliPrompts = {
      async select(_, choices) {
        const answer = answers.shift();
        const choice = choices.find(item => item.value === answer);
        if (!choice) throw new Error(`Missing choice ${answer}`);
        return choice.value;
      },
      async text(_, options) {
        const answer = answers.shift();
        if (answer === undefined) throw new PromptCancelled("Cancelled.");
        expect(options?.initialValue).toBe(answer === "America/Chicago" ? "UTC" : "25");
        expect(options?.validate?.(answer === "America/Chicago" ? "Bad/Timezone" : "101")).toBeDefined();
        expect(options?.validate?.(answer)).toBeUndefined();
        return answer;
      },
      multiselect: unexpected,
      password: unexpected,
      async confirm(_, initial) {
        expect(initial).toBe(false);
        expect(output.at(-2)).toContain("America/Chicago");
        expect(output.at(-1)).toContain("Existing schedules can deliver jobs again");
        return confirm();
      },
    };
    const terminal = createPluginCliHost({ interactive: true, io, prompts });
    const pipe = createPluginCliHost({ interactive: false, io, prompts });
    const run = (args: string[], host = terminal) => core.runPlugin("windline-automations", args, host);
    expect(await run(["setup", "--help"], pipe)).toBe(0);
    expect(output.at(-1)).toContain("windline plugin automations setup");
    expect(await run(["setup"], pipe)).toBe(2);
    expect(await run(["setup", "--json"])).toBe(2);
    const { id: account } = core.permissions.createUser("automation-setup-fixture");
    const read = "config.plugins.windline-automations.read";
    const write = "config.plugins.windline-automations.write";
    core.permissions.attachPrincipal("plugin:windline-automations", account);
    core.permissions.grantUserPermission(account, read);
    const permissionsBeforeSetup = core.permissions.getUserPermissions(account);
    expect(await run(["setup"])).toBe(1);
    expect(output.at(-1)).toContain(`windline permission grant "${account}" ${write}`);
    expect(output.at(-1)).not.toContain(read);
    expect(core.permissions.getUserPermissions(account)).toEqual(permissionsBeforeSetup);
    core.permissions.grantUserPermission(account, write);

    answers.push("enabled");
    expect(await run(["setup"])).toBe(130);
    answers.push("enabled", "America/Chicago", "12");
    expect(await run(["setup"])).toBe(0);
    expect(await readFile(path, "utf8")).toBe(original);

    const edited = original.replace("fixture.read", "fixture.inspect");
    confirm = async () => { await writeFile(path, edited); return true; };
    answers.push("enabled", "America/Chicago", "12");
    expect(await run(["setup"])).toBe(1);
    expect(output.at(-1)).toContain("Config revision is stale");
    expect(await readFile(path, "utf8")).toBe(edited);

    confirm = async () => true;
    answers.push("setup", "enabled", "America/Chicago", "12");
    expect(await run([])).toBe(0);
    expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({
      "windline-automations": {
        enabled: true, timezone: "America/Chicago", maxPerSession: 12, allowedPermissions: ["fixture.inspect"],
      },
    });
    expect(output.at(-1)).toContain("windline plugin reload automations");
    expect(answers).toEqual([]);
  } finally { await core.stop(); }
});
