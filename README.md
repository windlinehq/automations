# Windline Automations

Schedule a prompt or a tool call in the current Windline session. The plugin consumes
`agent@1`, exposes one `tools@1` tool named `automation` and stores its own schedules
and run history in SQLite. It requires Core and Agent with background-job support from SDK 0.4.0, and depends on the published `@windline/sdk` 0.6.0 package.

## Install

From this checkout with the matching Core checkout beside it, install the plugin
into a Windline home that already has the matching Agent and an inference provider.

```sh
export WINDLINE_HOME="${WINDLINE_HOME:?Set WINDLINE_HOME to the intended home}"
bun ../core/bin/windline.ts plugin install --local "$PWD" --copy
bun ../core/bin/windline.ts user create automation-service
bun ../core/bin/windline.ts principal attach plugin:windline-automations automation-service
bun ../core/bin/windline.ts permission grant automation-service \
  agent.background.execute 'agent.sessions.*' inference.run automations.manage
```

Grant the session owner `automations.manage`, `inference.run` and either
`agent.background.own` for all their own sessions or `agent.sessions.SESSION_ID.write`
for each target session. Limit the service account
to specific session write nodes instead of `agent.sessions.*` when possible.
If Agent has an exposed tool allowlist, include `windline-automations/automation`.
Restart Windline to load the plugin. A running runtime is required for delivery.

### Configure automation defaults

Run `windline plugin automations setup` in a terminal, or choose `setup` from
the Automations menu. Choose whether schedules can deliver jobs, the default
IANA time zone for new or replaced cron schedules, and the maximum number of
saved automations per session. Disabling delivery keeps saved schedules. Lowering
the limit affects new schedules and keeps existing ones.

If Automations has an attached service account, it needs
`config.plugins.windline-automations.read` and
`config.plugins.windline-automations.write` to save. Manage background job
permissions separately under [Operations and permissions](#operations-and-permissions).
Review the summary and explicitly confirm to save. Press Ctrl-C to cancel.
The wizard requires a terminal and takes no options. Run
`windline plugin reload automations` after saving, or start the runtime if it is stopped.

## Use in chat

Ask the agent to use `automation` to remind you at a specific time, summarize a
session on weekday mornings, or investigate a failed turn. A recurring example
in the tool's input format follows.

```json
{
  "action": "create",
  "name": "Weekday summary",
  "cron": "0 8 * * 1-5",
  "timezone": "America/New_York",
  "prompt": "Summarize decisions and unfinished work from this session."
}
```

Use exactly one schedule field per job.

| Field | Behavior |
| --- | --- |
| `at` | One future ISO timestamp with a zone, such as `2030-07-01T15:00:00Z`. |
| `cron` | Five fields, minute through weekday. The optional IANA `timezone` is saved with the schedule. |
| `event` | `turn_completed` or `turn_failed` responds to an ordinary turn ending in this session, including the turn that creates the job. Background, untrusted and cancelled turns are ignored. Use `manual` to run only on request. |

Set `delivery` to `queue` (default) or `interrupt`. An interruption stops active
work in that session and shows the job name as the title for a prompt.
Instead of a `prompt`, a job can supply `toolName` and an
optional `input` object. Agent's tool permissions and approvals still apply.

## Manage jobs

| Action | Input and effect |
| --- | --- |
| `list` | Returns saved jobs in this session, their IDs, status and next run. |
| `get` | Returns a single job by `id`. |
| `create` | Requires a name, a schedule, and a prompt or tool call. |
| `update` | Takes `id` and a complete replacement definition. Paused jobs stay paused. |
| `pause`, `resume` | Takes `id`. Pausing clears pending requests. Resuming recalculates the next occurrence. |
| `run` | Requests an extra delivery for an active, idle job by `id`. |
| `cancel` | Clears a pending request or cancels the specific Agent run for this job. |
| `history` | Shows up to 50 recent deliveries for `id`, including Agent run IDs, status, timestamps in Unix milliseconds and error codes. |
| `delete` | Deletes a job and its history by `id`. Cancel an active run first. |

The plugin CLI provides structured subcommands, `--help` usage, and an
interactive menu when run with no arguments on a TTY (`windline plugin automations`).
Add `--json` for machine-readable output; redirected or non-color output also
prints JSON.

```sh
windline plugin automations create "$SESSION_ID" \
  --name "Weekday summary" \
  --cron "0 8 * * 1-5" \
  --timezone America/New_York \
  --prompt "Summarize decisions and unfinished work from this session."
windline plugin automations list "$SESSION_ID"
windline plugin automations history "$SESSION_ID" "$JOB_ID"
windline plugin automations run "$SESSION_ID" "$JOB_ID" --json
```

Legacy raw JSON input is still accepted for scripts:

```sh
windline plugin automations "$SESSION_ID" '{"action":"list"}'
```

Core runs plugin CLI commands as `root`, so the CLI only manages root-owned
sessions. Other session owners manage their own jobs through chat. Legacy JSON
mode requires the session ID and a single JSON object argument, bypasses
interactive prompts, and always prints JSON. CLI invocations open the database
for management and session cleanup without starting a second delivery scheduler,
so deliveries stay owned by the running runtime.

## Operations and permissions

- Live settings include `enabled` (default true), `timezone` (UTC) and `maxPerSession`
  (25 saved jobs). Disabling delivery leaves schedules in place. The scheduler
  checks every second. Overdue occurrences are combined into one delivery after
  downtime. An occurrence during a previous run of that job is skipped.
- Only trusted session-owner input can call the management tool. The plugin
  rechecks ownership, session status and permissions before delivery. It sends
  internal, untrusted jobs. They cannot inherit Auto or Bypass approval.
- Jobs start with `inference.run` as their permission ceiling. Add exact permission
  nodes to `allowedPermissions` in the plugin's configuration for additional
  capabilities. The service and owner must also have the relevant grants.
  Jobs use the intersection of the saved and current lists. Updating the job
  refreshes its saved list. An inference harness with enabled native tools may
  additionally require `inference.native_tools.use`. Review the harness's native
  access before enabling it. Tool approvals can still need human input.
- The database stores job prompts and inputs in plain text in the private plugin
  data directory. Keep credentials out of these fields. Deleting the session
  removes its jobs and history. Archiving prevents delivery.
- Each occurrence is claimed in SQLite before dispatch. An interrupted dispatch
  without an Agent receipt is marked `unknown` after one minute. Check the session
  before retrying. Agent run outcomes are reconciled on subsequent ticks.

## Development

Build the SDK in the sibling Core checkout with `bun run build:sdk`, then run
`bun install --frozen-lockfile`, `bun run typecheck` and `bun test` here. The
integration test uses the sibling Agent checkout, an isolated home and a local
inference fixture.
