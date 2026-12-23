# `@gyoungwe/pi-bots`

Ephemeral workers resolve the installed `@gyoungwe/pi-bots` readonly entry from parent Pi settings and use the parent’s guarded `research_plan` tool with child identity. Egress also requires `@gyoungwe/pi-research` for `web_search` and `fetch_content`. Native startup fails if requested tools are missing. A committed action remains successful if its separate milestone fails; inspect `details.boardPostError` rather than retrying the action.

Explicit single dispatches need `task` plus a `brief` with string fields `goal`, `scope`, `acceptance`, `verify` and `report`. During the child prompt the readonly bundle delegates receipt submission to the active parent gate; the parent retains the dispatch handle and checks identity and revision before settlement.

**0.1.0** (released alongside `Drone v0.35.0`, tag [`pi-bots-v0.1.0`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-bots-v0.1.0)). See [CHANGELOG](CHANGELOG.md).

Pure Pi extension for bot definitions (`agents/*.md`), guarded `subagent` dispatch, structured handoff reports, `/bot` commands, persistent research items/waits, and `pi-core:memory.context` identity responses. Works standalone in plain Pi without any Drone host dependency; Drone `v0.35.0` bundles this release automatically.

## Install and configure in plain Pi

Packages in this repository are distributed as GitHub Release tarballs (not on the public npm registry).

- **Peer dependency**: `@earendil-works/pi-coding-agent`: `>=1.9.0 <2.0.0` (uses Pi 1.9 `systemPromptOptions.sections`, `appendUsage`, `before_agent_start` union events, `agent_settled`, `DefaultResourceLoader` `extensionsOverride`, and `createAgentSession`).

```sh
gh release download pi-bots-v0.1.0 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-pi-bots-0.1.0.tgz'
pi install ./gyoungwe-pi-bots-0.1.0.tgz
```

Or download `gyoungwe-pi-bots-0.1.0.tgz` from the [GitHub Release](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-bots-v0.1.0) and run `pi install /path/to/gyoungwe-pi-bots-0.1.0.tgz`.

Everything works without configuration:

- **Agent directory**: defaults to `~/.pi/agent` (override with `PI_CODING_AGENT_DIR`).
- **Bot definitions**: discovered from `agents/*.md` in user/project directories (project directories require a trusted project) plus package-contributed directories collected via `pi-bots:agents.dirs/v1`.
- **Tool exposure**: all tools belong to namespace `pi-bots`. Five orthogonal core dispatch/comm primitives (`subagent`, `subagent_control`, `bot_send`, `bot_reply`, `bot_report`) stay `exposure: "direct"`, while low-frequency roster/ledger/management tools (`bot_roster`, `handoff_candidates`, `item_*`, `bot_wait`, `bot_propose`) use `exposure: "deferred"` (discoverable via `tool_search` / `codemode`).

## Data Directory

All state is stored under `<agentDir>/pi-bots/` (typically `~/.pi/agent/pi-bots/`):

- `handoffs/<id>.json` — atomic handoff records written by `handoff_report` (with optional `steps` / `stepsSummary`)
- `runs.json` — run index for subagent dispatches
- `child-sessions/` — isolated persistent Pi transcripts used by the native fallback
- `items.json` — persistent research items & "needs you" ledger with optimistic locking (`version`)
- `waits.json` — one-shot event/deadline waits (`once: true`)
- `messages.json` — structured `BotMessageEnvelope` v2 messages (`bot_send`, `bot_reply`, `bot_report`) with single-line redacted summaries (<=140 chars)

## Subagent activity

The `subagent` tool defaults to a bounded 90-second wait and returns a live run handle when the child continues; `waitMode: "async"` or `waitMs: 0` returns immediately. Wait limits never cancel a child. Pass `sessionId` (or `runId`/`dispatchId`) to `subagent` to follow up a live child session in place, and use `subagent_control` (`action: "status" | "wait" | "stop"`) to inspect, wait (<=90s), or cancel runs.

Completed reviews that find issues report `outcome: succeeded` and `verdict: issue`. The execution outcome is independent of the review conclusion; reserve `failed` for execution failures.

Child runs persist `sessionId`, `sessionFile`, lifecycle state, outcome, revision, activity time, and active tool metadata in `runs.json`. The native fallback creates transcripts under `child-sessions/`; a child may resume a session by its persisted file. Writable child sessions receive `bot_report_done` and `bot_ask_parent` from the full entry; read-only child sessions use `handoff_report` with a blocked verdict when they need input. If an assistant turn ends without a report, the extension nudges once and then records `stopped_without_report` instead of treating free text as completion.

Activity updates add optional `stepCount`, `currentAction`, `task`, `brief`, `reviewFiles`, `activity`, and `recentActivities` fields. Each activity has `seq`, `kind`, optional `toolCallId`, `toolName`, `argsSummary` or `text`, `status`, `occurredAt`, and optional `durationMs`. Activity events contain bounded tool summaries or user-visible assistant text; sensitive argument keys and credential-like values are redacted, thinking content is excluded, and the recent list is capped at 12 events. Tool update bursts are coalesced for 300 ms; starts, ends, and terminal updates are sent immediately. A 10-minute quiet period marks a run stalled only when no tool call is active; it never kills the session.

## Entries, Tools & Commands

| Entry | What it is |
|---|---|
| `dist/index.mjs` | Full `pi.extensions` entry: registers `subagent`, `subagent_control`, `bot_send`, `bot_reply`, `bot_report`, `handoff_candidates`, `item_open`, `item_update`, `item_note`, `item_close`, `bot_wait`, `bot_propose`, `research_plan`, `/bot`, `/swarm`, `/items`, `/item answer`, `/wait`, `agents/` write guard, `before_agent_start` role prompt switching, and event responders. |
| `dist/index.readonly.mjs` | Read-only `pi.extensions` entry: registers `bot_roster`, `item_list`, `item_show` (`readOnlyHint: true`, deferred) at load time, plus child-session tools (`bot_report`, `bot_reply`, guarded `subagent` for non-`review` bots) at `session_start` when a child `RunContext` is active. Bot child sessions select this entry alone. |
| `dist/lib.mjs` (package `"."`) | Pi-free library: types, event topic constants, guard helpers, batch barrier protocol (`BATCH_FLUSH_REASONS`, `BatchFlushReason`, `resolveBatchFlushReason`, `formatBatchSummary`, `buildBatchWakeupDetails`), and store exports. |
| `dist/store.mjs` (package `"./store"`) | Pi-free read-only store subpath: bot roster (`readBotRoster`), handoffs (`readHandoff`, `listHandoffs`, `findLatestReviewHandoff`, `verifyHandoffFiles`), run records (`readRunRecord`, `listRunRecords`), research items (`readItems`, `readItem`, `VersionConflictError`), waits (`readWaits`, `readWait`, `listArmedWaits`, `matchWaitFilter`), read-only plan projections & blind isolation (`readGroupedPlansOverview`, `listPlanBoardProjections`, `readPlanBoardProjection`, `readIsolatedBlindSessions`, `hasPlanStoreFiles`), bounded runtime ledger readers (`readRunsLedger`, `readHandoffLedgerEntry`, `readHandoffsLedger`, `readMessagesLedger`, `readBotRuntimeLedger`), `BOT_PROPOSAL_CUSTOM_TYPE`, and paths (`getPiBotsPaths`). |

## Events (`pi.events`)

All requests follow [PI-EXTENSION-CONVENTIONS.md](../../docs/PI-EXTENSION-CONVENTIONS.md) §3 (`v: 1` payload with synchronous `reply` callback; graceful fallback when unclaimed):

- `pi-bots:agents.dirs/v1` — collect package-contributed `agents/` directories and protected IDs.
- `pi-bots:bundled.verify/v1` — ask host to verify bundled bot digest (unclaimed: trust bundled dir).
- `pi-bots:approval.confirm/v1` — ask host to render first-use approval card (unclaimed: `ctx.ui.confirm`).
- `pi-bots:slot/v1` — acquire/release global concurrency slot (unclaimed: local semaphore).
- `pi-bots:session.spawn/v1` — ask host to spawn or resume a child `AgentSession`, returning its live handle and optional `sessionFile`; unclaimed native fallback loads full extensions for writable non-`review` bots, restricts `review`/read-only bots to `**/*.readonly.*`, picks only declared `mcpServers`, and persists transcripts in `child-sessions/`.
- `pi-bots:handoff.sign/v1` & `pi-bots:handoff.verify/v1` — sign/verify handoff records (unclaimed: `signed: false`).
- `pi-bots:handoff.query/v1` — answered by `pi-bots` for delivery gate queries.
- `pi-bots:candidate.adopt/v1` — delegate confirmed candidate adoption to owner packages (unclaimed: error).
- `pi-bots:item.answered/v1` — emitted when `/items` or `/item answer` records a human decision.
- `pi-bots:wait.changed/v1` — emitted when `bot_wait` creates or cancels a one-shot wait.
- `pi-bots:run.state/v1` & `pi-bots:run.settled/v1` — run lifecycle and completion/block/cancel receipts for host synchronization and parent wake-up.
- `pi-bots:bot.message/v1` & `pi-bots:bot.receipt/v1` — structured `BotMessageEnvelope` v2 messages and completion receipts (`summary` <= 140 chars single-line, credentials/sensitive paths redacted).
- `pi-bots:event.emit/v1` & `pi-bots:wait.triggered/v1` — internal event bus for firing one-shot waits (including `handoff.completed` emitted after `handoff_report`).
- `pi-core:memory.context` — answered by `pi-bots` with branded `bot:<id>` identity.

## Verification

```sh
npm run --workspace @gyoungwe/pi-bots check
```

`check` runs `tsc -p tsconfig.json --noEmit`, `tsc -p tsconfig.build.json --noEmit`, deterministic `build:check` & `build`, `vitest run`, and `scripts/smoke.mjs` (packed tarball install and Pi resource loader verification). At the repository root, `npm run smoke:pi-cli-extensions` verifies real Pi CLI installation and tool loading.
