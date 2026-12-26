import Ajv from "ajv/dist/2020.js";
import { Cron } from "croner";
import type { ToolSpec } from "@windline/sdk";

const actions = ["create", "update", "list", "get", "pause", "resume", "run", "cancel", "history", "delete"] as const;
const text = (maxLength: number) => ({ type: "string", maxLength, pattern: "\\S" });
export const permission = "automations.manage";
export const spec: ToolSpec = {
  name: "automation", provider: "windline-automations", permission,
  description: "Manage automations in this session. Create or fully replace a schedule with a name, a prompt or toolName and exactly one of at, cron or event. Use list to find IDs. Run requests an extra delivery. Cancel stops this automation's queued or running delivery. Cancel an in-flight run before deleting its schedule.",
  idempotency: "non_idempotent",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["action"],
    properties: {
      action: { type: "string", enum: actions },
      id: { ...text(64), description: "Required except for list and create." },
      name: text(120), prompt: text(16000),
      at: { ...text(40), description: "One-time ISO timestamp with Z or an explicit offset." },
      cron: { ...text(128), description: "Recurring five-field cron expression, minute through weekday." },
      timezone: { ...text(100), description: "IANA time zone for cron." },
      event: { type: "string", enum: ["turn_failed", "turn_completed", "manual"], description: "React to a trusted turn in this session or wait for an explicit run request." },
      delivery: { type: "string", enum: ["queue", "interrupt"], default: "queue" },
      toolName: text(150), input: { type: "object" },
    },
  },
};

export type Definition = {
  name: string;
  at?: string;
  cron?: string;
  timezone?: string;
  event?: "turn_failed" | "turn_completed" | "manual";
  delivery?: "queue" | "interrupt";
  prompt?: string;
  toolName?: string;
  input?: Record<string, unknown>;
};
export type Command = Partial<Definition> & { action: typeof actions[number]; id?: string };
const valid = new Ajv({ ownProperties: true }).compile<Command>(spec.inputSchema!);

export function parse(raw: unknown): Command {
  if (!valid(raw)) throw new Error("Invalid automation command. Check the action and fields.");
  const { action, id, ...fields } = raw;
  if ((action !== "create" && action !== "list") !== (id !== undefined))
    throw new Error("Supply an ID only for actions on a saved automation.");
  if (action !== "create" && action !== "update" && Object.keys(fields).length)
    throw new Error("Only create and update accept schedule fields.");
  return raw;
}

function timestamp(at: string) {
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(at)
    || !Number.isFinite(Date.parse(at)) || new Date(at.slice(0, 10)).toISOString().slice(0, 10) !== at.slice(0, 10))
    throw new Error("Use an ISO timestamp with an explicit time zone.");
  return Date.parse(at);
}

export function validateTimeZone(value: string): string | undefined {
  if (!value || value.length > 100) return "Enter a valid IANA time zone, such as UTC or America/New_York.";
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
  } catch {
    return "Enter a valid IANA time zone, such as UTC or America/New_York.";
  }
}

export function nextTime(job: Definition, now: number): number | null {
  if (job.at) return timestamp(job.at);
  if (!job.cron) return null;
  const pattern = job.cron.trim();
  if (pattern.split(/\s+/).length !== 5 || !/^[\dA-Za-z*,/\s-]+$/.test(pattern))
    throw new Error("Use a five-field cron expression.");
  try {
    new Intl.DateTimeFormat("en", { timeZone: job.timezone });
    const next = new Cron(pattern, { paused: true, timezone: job.timezone }).nextRun(new Date(now));
    if (next) return next.getTime();
  } catch {}
  throw new Error("Invalid cron schedule or time zone.");
}

export function definition(command: Command, timezone: string, now: number) {
  const { action, id, name, ...fields } = command;
  if (!name || [fields.at, fields.cron, fields.event].filter(Boolean).length !== 1)
    throw new Error("Supply a name and exactly one of at, cron or event.");
  if (fields.timezone && !fields.cron) throw new Error("Only cron schedules use timezone.");
  if (!!fields.prompt === !!fields.toolName || (fields.input && !fields.toolName) || fields.toolName === spec.name)
    throw new Error("Supply either a prompt or another tool name with optional input.");
  const job: Definition = { name, ...fields, delivery: fields.delivery ?? "queue" };
  if (job.cron) job.timezone ??= timezone;
  if (JSON.stringify(job).length > 65536) throw new Error("Automation is too large.");
  const next = nextTime(job, now);
  if (next !== null && next <= now) throw new Error("Schedule must be in the future.");
  return { job, next };
}
