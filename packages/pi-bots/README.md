# `@gyoungwe/pi-bots`

Pure Pi extension for bot definitions (`agents/*.md`), guarded `subagent` dispatch, structured handoff reports, `/bot` commands, and `pi-core:memory.context` identity responses. Works standalone in plain Pi without any Drone host dependency.

## Peer Dependency

- `@earendil-works/pi-coding-agent`: `>=1.7.0 <2.0.0` (uses Pi 1.7 `before_agent_start` union events, `agent_settled`, `DefaultResourceLoader` `extensionsOverride`, and `createAgentSession`).

## Data Directory

All state is stored under `<agentDir>/pi-bots/` (typically `~/.pi/agent/pi-bots/`):

- `handoffs/<id>.json` — atomic handoff records written by `handoff_report` (with optional `steps` / `stepsSummary`)
- `runs.json` — run index for subagent dispatches
- `items.json` — persistent research items & "needs you" ledger with optimistic locking (`version`)
- `waits.json` — one-shot event/deadline waits (`once: true`)

## Tools & Commands

- **Main entry (`dist/index.mjs`)**: `subagent`, `handoff_candidates`, `item_open`, `item_update`, `item_note`, `item_close`, `bot_wait`, `bot_propose`, `/bot` (`list`, `use <id>`, `ask <id> <prompt>`, `run <id> [--source channel|schedule] <prompt>`, `create [--overwrite] <json>`), `/items [all|needs_you|waiting]`, `/item answer <id> <text-or-option-index>`.
- **Read-only entry (`dist/index.readonly.mjs`)**: `bot_roster`, `item_list`, `item_show` (`readOnlyHint: true`), plus child-session tools (`contact_supervisor`, `handoff_report`, guarded `subagent` for non-`review` bots) registered at `session_start` when a child `RunContext` is active.

## Subpath Exports (Pi-free)

- `@gyoungwe/pi-bots`: library types, event topic constants, guard helpers, and store exports.
- `@gyoungwe/pi-bots/store`: read-only access to bot roster (`readBotRoster`), handoffs (`readHandoff`, `listHandoffs`, `findLatestReviewHandoff`, `verifyHandoffFiles`), run records (`readRunRecord`, `listRunRecords`), research items (`readItems`, `readItem`, `VersionConflictError`), waits (`readWaits`, `readWait`, `listArmedWaits`, `matchWaitFilter`), `BOT_PROPOSAL_CUSTOM_TYPE`, and paths (`getPiBotsPaths`).

## Events (`pi.events`)

All requests follow `docs/PI-EXTENSION-CONVENTIONS.md` §3 (`v: 1` payload with synchronous `reply` callback; graceful fallback when unclaimed):

- `pi-bots:agents.dirs/v1` — collect package-contributed `agents/` directories and protected IDs.
- `pi-bots:bundled.verify/v1` — ask host to verify bundled bot digest (unclaimed: trust bundled dir).
- `pi-bots:approval.confirm/v1` — ask host to render first-use approval card (unclaimed: `ctx.ui.confirm`).
- `pi-bots:slot/v1` — acquire/release global concurrency slot (unclaimed: local semaphore).
- `pi-bots:session.spawn/v1` — ask host to spawn child `AgentSession` (unclaimed: in-process `createAgentSession` with readonly extension filter).
- `pi-bots:handoff.sign/v1` & `pi-bots:handoff.verify/v1` — sign/verify handoff records (unclaimed: `signed: false`).
- `pi-bots:handoff.query/v1` — answered by `pi-bots` for delivery gate queries.
- `pi-bots:candidate.adopt/v1` — delegate confirmed candidate adoption to owner packages (unclaimed: error).
- `pi-bots:item.answered/v1` — emitted when `/items` or `/item answer` records a human decision.
- `pi-bots:wait.changed/v1` — emitted when `bot_wait` creates or cancels a one-shot wait.
- `pi-bots:event.emit/v1` & `pi-bots:wait.triggered/v1` — internal event bus for firing one-shot waits (including `handoff.completed` emitted after `handoff_report`).
- `pi-core:memory.context` — answered by `pi-bots` with branded `bot:<id>` identity.
