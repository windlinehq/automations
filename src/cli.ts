import type { CliDocSpec, PluginCliHost, PluginRunInvocation } from "@windline/sdk";
import { configPermissions } from "@windline/sdk";
import { validateTimeZone } from "./commands";

export type ExecuteAutomation = (sessionId: string, userId: string, command: unknown) => Promise<unknown>;

const usage = `Usage
  windline plugin automations setup
  windline plugin automations list <session-id> [--json]
  windline plugin automations get <session-id> <id> [--json]
  windline plugin automations create <session-id> --name <name> (--prompt <text> | --tool <name> [--input <json>]) (--at <iso> | --cron <expr> [--timezone <tz>] | --event <kind>) [--delivery <queue|interrupt>] [--json]
  windline plugin automations update <session-id> <id> --name <name> ... [--json]
  windline plugin automations <pause|resume|run|cancel|history|delete> <session-id> <id> [--json]
  windline plugin automations <session-id> '<json>'`;

export const automationsCliDoc: CliDocSpec = {
  title: "Windline Automations",
  command: "windline plugin automations",
  sections: [
    {
      title: "Configuration",
      commands: [{
        name: "setup", hint: "Set delivery, time zone and per-session limits",
        tip: "Requires an interactive terminal. Review the settings before saving.",
      }],
    },
    {
      title: "Inspect",
      commands: [
        { name: "list", hint: "List automations in a session", args: "<session-id> [--json]" },
        { name: "get", hint: "Show one saved automation", args: "<session-id> <id> [--json]" },
        { name: "history", hint: "Show delivery history for an automation", args: "<session-id> <id> [--json]" },
      ],
    },
    {
      title: "Schedule & control",
      commands: [
        {
          name: "create",
          hint: "Create a scheduled or event-driven automation",
          args: "<session-id> --name <name> [options]",
          flags: [
            { flag: "--name <name>", hint: "Human-readable automation name" },
            { flag: "--prompt <text>", hint: "Prompt to send to the session" },
            { flag: "--tool <name>", hint: "Tool name to invoke instead of a prompt" },
            { flag: "--input <json>", hint: "JSON object input for --tool" },
            { flag: "--cron <expr>", hint: "Five-field cron expression" },
            { flag: "--timezone <tz>", hint: "IANA time zone for --cron" },
            { flag: "--at <iso>", hint: "One-time ISO timestamp with explicit zone" },
            { flag: "--event <kind>", hint: "Trigger on manual, turn_completed or turn_failed" },
            { flag: "--delivery <mode>", hint: "Delivery mode: queue (default) or interrupt" },
            { flag: "--json", hint: "Print JSON output" },
          ],
        },
        { name: "update", hint: "Replace an existing automation schedule", args: "<session-id> <id> --name <name> [options]" },
        { name: "run", hint: "Trigger an extra delivery now", args: "<session-id> <id> [--json]" },
        { name: "pause", hint: "Pause future deliveries", args: "<session-id> <id> [--json]" },
        { name: "resume", hint: "Resume a paused automation", args: "<session-id> <id> [--json]" },
        { name: "cancel", hint: "Cancel a queued or running delivery", args: "<session-id> <id> [--json]" },
        { name: "delete", hint: "Permanently delete a saved automation", args: "<session-id> <id> [--json]" },
      ],
    },
  ],
  tip: `Raw JSON input is still accepted: windline plugin automations <session-id> '{"action":"list"}'`,
};

const actionNames = ["list", "get", "create", "update", "pause", "resume", "run", "cancel", "history", "delete"] as const;
type ActionName = (typeof actionNames)[number];

const scheduleFlags = new Set([
  "--name", "--prompt", "--tool", "--input", "--at", "--cron", "--timezone", "--event", "--delivery", "--json",
]);

function out(cli: PluginCliHost | undefined, line: string): void {
  if (cli) cli.io.out(line);
  else console.log(line);
}

function err(cli: PluginCliHost | undefined, line: string): void {
  if (cli) cli.io.err(line);
  else console.error(line);
}

function parseFlags(args: readonly string[], allowed: ReadonlySet<string>): { flags: Map<string, string | true>; positional: string[] } {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    if (!allowed.has(arg)) throw new UsageError(`Unknown option ${JSON.stringify(arg)}.`);
    if (flags.has(arg)) throw new UsageError(`Option ${arg} was provided more than once.`);
    if (arg === "--json") {
      flags.set(arg, true);
      continue;
    }
    const next = args[++i];
    if (next === undefined || next.startsWith("--")) throw new UsageError(`Option ${arg} requires a value.`);
    flags.set(arg, next);
  }
  return { flags, positional };
}

class UsageError extends Error {
  readonly topic?: readonly string[];
  constructor(message: string, topic?: readonly string[]) {
    super(message);
    this.topic = topic;
  }
}

function strFlag(flags: Map<string, string | true>, key: string): string | undefined {
  const value = flags.get(key);
  return typeof value === "string" ? value : undefined;
}

function buildScheduleFields(flags: Map<string, string | true>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const map: [string, string][] = [
    ["--name", "name"],
    ["--prompt", "prompt"],
    ["--tool", "toolName"],
    ["--at", "at"],
    ["--cron", "cron"],
    ["--timezone", "timezone"],
    ["--event", "event"],
    ["--delivery", "delivery"],
  ];
  for (const [flagName, fieldName] of map) {
    const value = strFlag(flags, flagName);
    if (value !== undefined) fields[fieldName] = value;
  }
  const rawInput = strFlag(flags, "--input");
  if (rawInput !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(rawInput); } catch { throw new UsageError("Expected a JSON object for --input."); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new UsageError("Expected a JSON object for --input.");
    }
    fields.input = parsed;
  }
  return fields;
}

function formatResult(cli: PluginCliHost | undefined, action: ActionName, data: unknown, json: boolean): void {
  if (json || !cli?.ui.color) {
    out(cli, JSON.stringify(data, null, 2));
    return;
  }
  if (action === "list" && Array.isArray(data)) {
    if (!data.length) {
      out(cli, cli.emptyHint("No automations.", "windline plugin automations create <session-id>"));
      return;
    }
    out(cli, cli.table(
      ["ID", "Name", "Status", "Next Run"],
      data.map((item: Record<string, unknown>) => {
        const status = String(item.status ?? "");
        const styledStatus = status === "active"
          ? status
          : cli.badge(status, status === "paused" ? "warning" : "neutral");
        return [
          String(item.id ?? ""),
          String(item.name ?? ""),
          styledStatus,
          item.nextRunAt ? String(item.nextRunAt) : "-",
        ];
      }),
      { rawColumns: [2] },
    ));
    return;
  }
  if (action === "history" && Array.isArray(data)) {
    if (!data.length) {
      out(cli, cli.emptyHint("No delivery history yet."));
      return;
    }
    out(cli, cli.table(
      ["Run", "Status", "Started", "Finished"],
      data.map((item: Record<string, unknown>) => {
        const status = String(item.status ?? "");
        const styledStatus = status === "completed" || status === "queued"
          ? status
          : cli.badge(status, status === "failed" ? "danger" : "warning");
        return [
          String(item.runId ?? "-"),
          styledStatus,
          typeof item.started === "number" ? new Date(item.started).toISOString() : "-",
          typeof item.finished === "number" ? new Date(item.finished).toISOString() : "-",
        ];
      }),
      { rawColumns: [1] },
    ));
    return;
  }
  if (action === "get" && data && typeof data === "object" && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    const entries: [string, string][] = [
      ["ID", cli.terminalLine(String(rec.id ?? ""))],
      ["Name", cli.terminalLine(String(rec.name ?? ""))],
      ["Status", cli.terminalLine(String(rec.status ?? ""))],
    ];
    if (rec.cron) entries.push(["Cron", cli.terminalLine(String(rec.cron))]);
    if (rec.timezone) entries.push(["Timezone", cli.terminalLine(String(rec.timezone))]);
    if (rec.at) entries.push(["At", cli.terminalLine(String(rec.at))]);
    if (rec.event) entries.push(["Event", cli.terminalLine(String(rec.event))]);
    if (rec.delivery) entries.push(["Delivery", cli.terminalLine(String(rec.delivery))]);
    if (rec.nextRunAt) entries.push(["Next Run", cli.terminalLine(String(rec.nextRunAt))]);
    out(cli, cli.keyValues(entries));
    return;
  }
  out(cli, JSON.stringify(data, null, 2));
}

async function promptScheduleFlags(cli: PluginCliHost): Promise<string[]> {
  const name = await cli.prompts.text("Automation name", { placeholder: "Daily summary" });
  const triggerKind = await cli.prompts.select("Trigger type", [
    { value: "cron", label: "Cron", hint: "Recurring five-field cron schedule" },
    { value: "at", label: "One-time", hint: "Run once at an ISO timestamp" },
    { value: "event", label: "Event / manual", hint: "React to a turn or manual run" },
  ]);
  const triggerArgs: string[] = [];
  if (triggerKind === "cron") {
    triggerArgs.push("--cron", await cli.prompts.text("Cron expression", { placeholder: "0 9 * * *" }));
    const tz = await cli.prompts.text("Time zone (leave blank for default)", { placeholder: "UTC", allowEmpty: true });
    if (tz) triggerArgs.push("--timezone", tz);
  } else if (triggerKind === "at") {
    triggerArgs.push("--at", await cli.prompts.text("ISO timestamp with zone", { placeholder: "2030-01-01T12:00:00Z" }));
  } else {
    const event = await cli.prompts.select("Event trigger", [
      { value: "manual", hint: "Run only when requested" },
      { value: "turn_completed", hint: "Run after a completed owner turn" },
      { value: "turn_failed", hint: "Run after a failed owner turn" },
    ]);
    triggerArgs.push("--event", event);
  }
  const targetKind = await cli.prompts.select("Action", [
    { value: "prompt", label: "Prompt", hint: "Send a prompt message to the session" },
    { value: "tool", label: "Tool", hint: "Invoke a specific tool" },
  ]);
  const targetArgs: string[] = [];
  if (targetKind === "prompt") {
    targetArgs.push("--prompt", await cli.prompts.text("Prompt", { placeholder: "Check the build status" }));
  } else {
    targetArgs.push("--tool", await cli.prompts.text("Tool name", { placeholder: "read" }));
    const input = await cli.prompts.text("Tool input JSON (optional)", { placeholder: '{"path":"README.md"}', allowEmpty: true });
    if (input) targetArgs.push("--input", input);
  }
  const delivery = await cli.prompts.select("Delivery mode", [
    { value: "queue", hint: "Queue after any active turn" },
    { value: "interrupt", hint: "Interrupt active work" },
  ]);
  return ["--name", name, ...triggerArgs, ...targetArgs, "--delivery", delivery];
}

async function setupAutomations({ context, token, userId }: PluginRunInvocation, cli: PluginCliHost): Promise<number> {
  if (userId !== "root") throw new Error("Run setup from the local Windline CLI.");
  const principal = `plugin:${context.name}`;
  const account = context.permissions.resolvePrincipal(principal);
  if (account !== null) {
    const missing = [configPermissions.read(context.name), configPermissions.write(context.name)]
      .filter(permission => !context.permissions.check({ userId: account, permission }).allowed);
    if (missing.length) {
      const id = JSON.stringify(account);
      throw new Error(`Automations setup requires ${missing.join(" and ")} for ${principal}, bound to ${id}. ` +
        `Review its access with windline permission list ${id}. ` +
        `If you choose to authorize setup, add missing grants with windline permission grant ${id} ${missing.join(" ")}. ` +
        "Existing denies still take precedence.");
    }
  }
  const current = await context.config.describe(token, context.name);
  if (!current.writable) throw new Error("Automations configuration is read-only for this CLI invocation.");

  const savedEnabled = current.values.enabled !== false;
  const savedTimezone = String(current.values.timezone ?? "UTC");
  const savedLimit = Number(current.values.maxPerSession ?? 25);
  const deliveryChoices = [
    { value: "enabled", label: "Enabled", hint: "Saved schedules can deliver jobs" },
    { value: "disabled", label: "Disabled", hint: "Pause delivery and keep saved schedules" },
  ];
  if (!savedEnabled) deliveryChoices.reverse();
  const enabled = await cli.prompts.select("Automation delivery", deliveryChoices) === "enabled";
  const timezone = await cli.prompts.text("Default time zone for cron schedules", {
    initialValue: savedTimezone,
    validate: validateTimeZone,
  });
  const maxPerSession = Number(await cli.prompts.text("Maximum saved automations per session", {
    initialValue: String(savedLimit),
    validate: value => /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= 100
      ? undefined : "Enter a whole number from 1 to 100.",
  }));
  const patch = {
    ...(enabled !== savedEnabled ? { enabled } : {}),
    ...(timezone !== savedTimezone ? { timezone } : {}),
    ...(maxPerSession !== savedLimit ? { maxPerSession } : {}),
  };
  if (!Object.keys(patch).length) {
    cli.io.out("Automations already use these settings.");
    return 0;
  }
  cli.io.out(cli.keyValues([
    ["Automation delivery", enabled ? "Enabled" : "Disabled"],
    ["Default cron time zone", cli.terminalLine(timezone)],
    ["Maximum saved automations per session", String(maxPerSession)],
  ]));
  if (enabled && !savedEnabled) cli.io.out("Existing schedules can deliver jobs again after these settings take effect.");
  if (!await cli.prompts.confirm("Save these Automations settings?", false)) return 0;
  await context.config.patch(token, context.name, current.revision, patch);
  cli.io.out("Saved. Run windline plugin reload automations to apply changes, or start the runtime.");
  return 0;
}

export async function runAutomationsCli(
  invocation: PluginRunInvocation,
  execute: ExecuteAutomation,
): Promise<number> {
  const { userId, cli } = invocation;
  let args = [...invocation.args];

  const topic = cli
    ? cli.parseHelpTopic(args, automationsCliDoc)
    : args[0] === "help"
      ? args.slice(1)
      : args.length === 1 && (args[0] === "--help" || args[0] === "-h")
        ? []
        : args.length === 2 && (args[1] === "--help" || args[1] === "-h")
          ? [args[0]!]
          : undefined;

  if (topic) {
    if (!topic.length && !cli?.interactive) {
      out(cli, usage);
      return 0;
    }
    if (cli) {
      const rendered = cli.renderHelp(automationsCliDoc, topic);
      if (rendered) {
        out(cli, rendered);
        return 0;
      }
      err(cli, cli.ui.pc.red("Unknown help topic. Try windline plugin automations --help."));
      return 2;
    }
    out(cli, usage);
    return 0;
  }

  // Legacy syntax: windline plugin automations <session-id> '<json>'
  if (args.length === 2 && args[0] && args[0] !== "setup" && !actionNames.includes(args[0] as ActionName) && args[1]?.trimStart().startsWith("{")) {
    const command = JSON.parse(args[1]);
    out(cli, JSON.stringify(await execute(args[0], userId, command), null, 2));
    return 0;
  }

  if (args.length === 0 && !cli?.interactive) {
    err(cli, usage);
    return 2;
  }

  try {
    let guided = false;
    if (cli?.interactive && args.length === 0) {
      const picked = await cli.browseMenu(automationsCliDoc);
      if (!picked) return 0;
      args = picked;
      guided = true;
    }

    if (args[0] === "setup") {
      if (!cli?.interactive || args.length !== 1) {
        throw new UsageError("Run windline plugin automations setup without options in an interactive terminal.", ["setup"]);
      }
      return await setupAutomations(invocation, cli);
    }

    const action = args[0] as ActionName;
    if (!actionNames.includes(action)) {
      throw new UsageError(`Unknown automations command "${args[0] ?? ""}".`, []);
    }

    // Complete missing positional args interactively on a TTY, feeding the exact same argv path.
    if (cli?.interactive && !args.includes("--json")) {
      const rest = args.slice(1);
      if (!rest.some((item) => item.startsWith("--"))) {
        if (action === "list" && rest.length < 1) {
          const sessionId = await cli.prompts.text("Session ID");
          args = ["list", sessionId];
          guided = true;
        } else if (action === "create" && rest.length < 2) {
          const sessionId = rest[0] ?? await cli.prompts.text("Session ID");
          const scheduleArgs = await promptScheduleFlags(cli);
          args = ["create", sessionId, ...scheduleArgs];
          guided = true;
        } else if (action === "update" && rest.length < 3) {
          const sessionId = rest[0] ?? await cli.prompts.text("Session ID");
          let id = rest[1];
          if (!id) {
            const items = await execute(sessionId, userId, { action: "list" }) as Array<{ id: string; name?: string; status?: string }>;
            if (!items.length) throw new Error("No automations in this session.");
            id = await cli.prompts.select("Automation", items.map((item) => ({
              value: item.id,
              label: `${item.name ?? item.id} (${item.id})`,
              hint: item.status,
            })), true);
          }
          const scheduleArgs = await promptScheduleFlags(cli);
          args = ["update", sessionId, id, ...scheduleArgs];
          guided = true;
        } else if (action !== "list" && action !== "create" && action !== "update" && rest.length < 2) {
          const sessionId = rest[0] ?? await cli.prompts.text("Session ID");
          const items = await execute(sessionId, userId, { action: "list" }) as Array<{ id: string; name?: string; status?: string }>;
          if (!items.length) throw new Error("No automations in this session.");
          const id = await cli.prompts.select("Automation", items.map((item) => ({
            value: item.id,
            label: `${item.name ?? item.id} (${item.id})`,
            hint: item.status,
          })), true);
          args = [action, sessionId, id];
          guided = true;
        }
      }
    }

    const allowed = action === "create" || action === "update" ? scheduleFlags : new Set(["--json"]);
    const parsed = parseFlags(args.slice(1), allowed);
    const json = parsed.flags.has("--json");

    if (action === "list") {
      if (parsed.positional.length !== 1) throw new UsageError("Usage: list <session-id> [--json]", ["list"]);
      const data = await execute(parsed.positional[0]!, userId, { action: "list" });
      formatResult(cli, action, data, json);
      return 0;
    }

    if (action === "create") {
      if (parsed.positional.length !== 1) throw new UsageError("Usage: create <session-id> --name <name> ...", ["create"]);
      const fields = buildScheduleFields(parsed.flags);
      const data = await execute(parsed.positional[0]!, userId, { action: "create", ...fields });
      formatResult(cli, action, data, json);
      return 0;
    }

    if (action === "update") {
      if (parsed.positional.length !== 2) throw new UsageError("Usage: update <session-id> <id> --name <name> ...", ["update"]);
      const [sessionId, id] = parsed.positional as [string, string];
      const fields = buildScheduleFields(parsed.flags);
      const data = await execute(sessionId, userId, { action: "update", id, ...fields });
      formatResult(cli, action, data, json);
      return 0;
    }

    if (parsed.positional.length !== 2) throw new UsageError(`Usage: ${action} <session-id> <id> [--json]`, [action]);
    const [sessionId, id] = parsed.positional as [string, string];
    if (guided && cli?.interactive && (action === "delete" || action === "cancel")) {
      const prompt = action === "delete"
        ? `Permanently delete automation "${id}"?`
        : `Cancel active or queued run for automation "${id}"?`;
      if (!(await cli.prompts.confirm(prompt))) return 0;
    }
    const data = await execute(sessionId, userId, { action, id });
    formatResult(cli, action, data, json);
    return 0;
  } catch (error) {
    if (cli?.isCancelled(error)) return cli.printError(error);
    if (error instanceof UsageError) {
      if (cli?.interactive) return cli.printUsageError(error.message, automationsCliDoc, error.topic);
      err(cli, error.message);
      err(cli, usage);
      return 2;
    }
    if (cli) return cli.printError(error);
    throw error;
  }
}
