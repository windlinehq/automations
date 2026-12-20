import { TOOLS_EDITABLE_FIELDS } from "@windline/sdk";
import type {
  AgentRunEndedEvent, AgentSessionDeleteEvent, PluginContext, PluginDefinition, ToolErrorCode, ToolResult, ToolRunRecord, ToolsScopeProvider,
} from "@windline/sdk";
import { spec } from "./commands";
import { Scheduler } from "./scheduler";

let scheduler: Scheduler | undefined;
let context: PluginContext;
const runs = new Map<string, ToolRunRecord>();
const active = new Map<string, AbortController>();

function failure(errorCode: ToolErrorCode, text: string, cancelled = false): ToolResult {
  return { isError: true, errorCode, cancelled, content: [{ type: "text", text }] };
}

function agentCaller() {
  return "plugin:" + context.scopes.providers("agent@1")[0];
}

const tools: ToolsScopeProvider = {
  listTools(_, filter) {
    if (filter?.tags?.length || (filter?.prefix && !spec.name.startsWith(filter.prefix)) ||
        (filter?.names && !filter.names.includes(spec.name))) return [];
    return [structuredClone(spec)];
  },
  getTool(_, name) { return name === spec.name ? structuredClone(spec) : null; },
  async invokeTool({ caller }, request) {
    if (!scheduler || caller !== agentCaller() || request?.ownerInitiated !== true || request.untrusted ||
        request.delegation !== undefined || !request.ownerUserId || !request.sessionId || !request.runId)
      return failure("TOOL_PERMISSION_DENIED", "Only a trusted turn from the session owner can manage automations.");
    const { name, callId, sessionId, ownerUserId, runId, timeoutMs } = request;
    if (name !== spec.name) return failure("TOOL_NOT_FOUND", "Unknown tool.");
    if (!callId || runs.has(callId) || (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)))
      return failure("TOOL_INVALID_INPUT", "Invalid call ID or timeout.");
    const now = new Date().toISOString();
    const record: ToolRunRecord = {
      callId, sessionId, ownerUserId, runId, caller, provider: context.name, toolName: name,
      input: structuredClone(request.input), startedAt: now, updatedAt: now, status: "running",
    };
    const controller = new AbortController();
    const signals = [controller.signal];
    if (request.signal) signals.push(request.signal);
    const signal = AbortSignal.any(signals);
    const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    active.set(callId, controller);
    runs.set(callId, record);
    let result: ToolResult;
    try {
      const data = await scheduler.execute(sessionId, ownerUserId, record.input, signal);
      result = { content: [{ type: "text", text: JSON.stringify(data) }] };
    } catch (e) {
      result = signal.aborted ? failure("TOOL_ABORTED", "Automation cancelled.", true)
        : failure("TOOL_EXECUTION_ERROR", e instanceof Error ? e.message : "Automation failed.");
    } finally {
      clearTimeout(timer);
      if (active.get(callId) === controller) active.delete(callId);
    }
    record.updatedAt = record.finishedAt = new Date().toISOString();
    record.status = result.cancelled ? "cancelled" : result.isError ? "failed" : "completed";
    record.result = structuredClone(result);
    record.errorCode = result.errorCode;
    for (const [key, item] of runs) {
      if (runs.size <= 64) break;
      if (item.finishedAt) runs.delete(key);
    }
    return result;
  },
  cancelToolRun({ caller }, id) {
    if (caller !== agentCaller() || !active.has(id)) return false;
    active.get(id)!.abort();
    return true;
  },
  getToolRun({ caller }, id) {
    return caller === agentCaller() ? structuredClone(runs.get(id) ?? null) : null;
  },
  listToolRuns({ caller }, filter) {
    if (caller !== agentCaller()) return [];
    return structuredClone([...runs.values()].reverse().filter(r =>
      (!filter?.sessionId || r.sessionId === filter.sessionId) &&
      (!filter?.toolName || r.toolName === filter.toolName) &&
      (!filter?.runId || r.runId === filter.runId) &&
      (!filter?.status || r.status === filter.status)
    ).slice(0, Math.max(0, filter?.limit ?? 64)));
  },
};

export default {
  scopes: { "tools@1": tools },
  editableFields: TOOLS_EDITABLE_FIELDS,
  config: {
    validate(values) {
      if (values.timezone !== undefined) {
        try { new Intl.DateTimeFormat("en", { timeZone: String(values.timezone) }); }
        catch { throw new Error("Invalid automation time zone."); }
      }
    },
  },
  hooks: {
    "agent@1:SessionDelete": {
      end({ envelope, cancelled, runError, result }) {
        if (scheduler && !cancelled && !runError && envelope.emitter === agentCaller() &&
            (result as { deleted?: boolean })?.deleted === true)
          scheduler.removeSession((envelope.data as AgentSessionDeleteEvent).sessionId);
      },
    },
    "agent@1:RunEnded": {
      end({ envelope, cancelled, runError }) {
        if (scheduler && !cancelled && !runError && envelope.emitter === agentCaller())
          scheduler.ended(envelope.data as AgentRunEndedEvent);
      },
    },
  },
  init(ctx) {
    context = ctx;
    scheduler = new Scheduler(ctx);
    scheduler.start();
  },
  async run({ args, userId }) {
    const [session, json] = args;
    if (!scheduler || args.length !== 2 || !session || !json)
      throw new Error('Usage: windline plugin automations SESSION_ID \'{"action":"list"}\'');
    const command = JSON.parse(json);
    console.log(JSON.stringify(await scheduler.execute(session, userId, command), null, 2));
  },
  async unload() {
    for (const controller of active.values()) controller.abort();
    runs.clear();
    active.clear();
    const previous = scheduler;
    scheduler = undefined;
    await previous?.close();
  },
} satisfies PluginDefinition;
