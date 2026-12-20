import { expect, test } from "bun:test";
import { createPluginCliHost } from "@windline/core";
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
