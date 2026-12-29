# Changelog

## 0.5.2 (2026-12-29)

- Aligned `/bot use main` active tool filtering with core harness tools while excluding `bot_report`, removed stale write-tool names from `definition.ts`, and made `buildEventFreezeBridge` fail closed when no `plan.freeze` listener claims or returns a valid payload (Item #690 Stage 1B, #227).
- Bundled tightened `node-runtime/scrub-secrets` `Basic`/`Bearer` rules synced from Drone (Item #656, #224).

## 0.5.1 (2026-12-27)

- Bundled synced `node-runtime/scrub-secrets` rules covering single- and double-quoted `Bearer` and `Authorization` header values (Item #656).

## 0.5.0 (2026-12-26)

- Added four structured scientific audit fields (`scientificVerdict`, `independentUnit`, `nullComparison`, `testsExaminedCount`) to `bot_report` / `HandoffRecord` (#642, #218).
- Enforced the `review` hard gate via `validateScientificAuditFields` so review handoffs must report valid statistical audit metadata, permutation null-comparison checks, and consistent verdicts before completion (#642, #218).
- Extended Ed25519 v2 handoff receipt canonical signing and verification (`types-receipt.ts` / `types-receipt-validate.ts`) to cover the new scientific audit fields end-to-end (#642, #218).

## 0.4.5 (2026-12-23)

- Added transactional Swarm ticket auto-settlement (`settleEphemeralTicketDoneTx`, `reconcilePlanTerminalStateTx`, `persistMemberUpdateWithSettle`) on ephemeral member `done` transitions, advancing dependent tickets, releasing tickets on `failed`/`stopped` via `releaseEphemeralMemberTicketsTx`, and reporting remaining unbound ticket IDs (#573, #196).
- Guarded `rootBudgetLimit` units with `normalizePlanRootBudgetLimit` (`MIN_TOKEN_ROOT_BUDGET_LIMIT = 1000`, `0` = unlimited) and clarified token-unit descriptions for `rootBudgetLimit` and `reserveBudget` in `RESEARCH_PLAN_PARAMETERS` (#573, #196).
- Hardened ephemeral child session security and taint tracking: persisted `tainted`/`taintSources`/`autoSettleBlocked` on swarm member snapshots (`mergeSessionTaint`, `extractSessionTaint`) to prevent taint laundering across respawns, blocked child sessions from modifying `childSessionId` or rebinding tickets via `assertChildMemberUpdateAllowed`, and enforced scope isolation during member reconciliation (#573, #196).

## 0.4.4 (2026-12-22)

- Switched swarm runtime token accounting to effective billable tokens (`input + output + cacheWrite`, excluding `cacheRead`, falling back to `totalTokens` only when all three are absent or non-finite), raised `DEFAULT_RUN_BUDGET` to `maxTokens: 2_000_000`, `maxParallelPerParent: 6`, `maxTotalRuns: 24`, added `DRONE_SWARM_MAX_TOKENS` (`0` = unlimited) and monotonic parent-clamped `budget` overrides, 80% convergence reminders, user-turn budget refresh, `StallDetected` repeated-failure guard, and per-`(planId, rootRunId)` `plans.sqlite`/JSONL `root_budget_used` delta sync (#563, #194).
- Added `bot_report` to `EPHEMERAL_BASE_TOOLS` so every ephemeral child bot receives `bot_report` regardless of `exec`/`egress` capabilities (#563, #194).
- Decoupled `resolveResearchPlanCallerAccess` `isReadOnly` from `egress` (`!caps.exec`, requiring strict `exec === true` for child sessions) and documented `capabilities: { exec: true }` for writable `ephemeralRole` workers in `/swarm` (#563, #194).
- Wired `ephemeralMemberSync.onFinish` onto `controller.settled` for async/bounded timeouts with transactional `dispatchToken` stale-round protection and added plan/workspace-scoped `research_plan(action="status")` reconciliation against `runs.json` (#563, #194).

## 0.4.3 (2026-12-20)

- Scoped swarm plans to the canonical project directory: `/swarm status` lists only the current project's plans by default, and `/swarm status <planId> --all` inspects another project's plan explicitly (#548).
- Recovered every claimed/running step held by an aborted or failed ephemeral member in the member-status transaction through legal transitions (`running -> parked -> ready`) (#548).
- Surfaced swarm ledger member-sync failures as `details.memberSyncError` instead of swallowing them, and replayed a failed member-finish write on the next `research_plan` call (reporting `details.memberSyncErrors` while it still fails), so a busy or rejected ledger no longer leaves the member's steps stuck in `claimed`/`running` (#548).

## 0.2.0 (2026-12-10)

- Added Orca-aligned asynchronous resumable child-bot lifecycle (`queued | running | needs_input | paused | finished | cancelled`), monotonic `revision` CAS, activity-driven liveness (no fixed wall-clock timeout; 10-minute stall indicator without aborting active tools), and versioned `pi-bots:run.state/v1` + `pi-bots:run.settled/v1` events (T924a, #166).
- Upgraded signed `HandoffRecord` to v2 (`outcome`, `reportSource`, `artifacts`, `checksRun`, `reportPath`, `openQuestions`, `blockingReason`, `nextAction`, `lastOutput` redacted/bounded) with full v1 read/verify compatibility, downgrade rejection, and Completion Gate (`bot_report_done`, `bot_ask_parent`, backward-compatible `handoff_report`, 1-shot auto-nudge before `stopped_without_report`).
- Added persistent pure-Pi child session fallback with realpath-validated `resumeSessionFile`, bounded-wait default (≤90s ceiling without killing background children) plus `async` dispatch, and `subagent_send` / `subagent_status` / `subagent_wait` / `subagent_stop` control tools (excluded from `index.readonly.mjs`).

## 0.1.7 (2026-12-10)

- Added bounded, redacted live child-session activity streaming (`SubagentActivityEvent`, `stepCount`, `currentAction`, `recentActivities`, initial `task`/`brief`/`reviewFiles`) via `subagent` `onUpdate` across `single`, `parallel`, and `chain` modes without exposing `thinking` or credentials (T920a, #164).
- Propagated subagent child-session failures cleanly to parent callers (T894, #161).

## 0.1.6 (2026-12-08)

- Hardened child-session runner/guards against security and race edge cases, consolidated `node-runtime` helpers, and pre-split `child-session.ts` into `child-usage.ts` (T891, #158, #159).

## 0.1.5 (2026-12-08)

- Hardened readonly child-session write-tool blocking, ensured session disposal and map cleanup when `bindExtensions` throws with idempotent rekey, and added explicit `handoff_report` schema with optional `findings[].evidence` compatibility (T887, #156).

## 0.1.4

- Awaited `session_shutdown` before child `session.dispose()` to prevent lease leaks and forwarded `pi-*` extension settings namespaces (such as `pi-knowledge` / `pi-research`) into child sessions (T881a-ext, #154).

## 0.1.3

- Slimmed build artifacts with shared esbuild/JSON Schema helpers and hardened atomic store writes, path safety, and guard checks (T841, #150).

## 0.1.1

- Forward child session token/cost usage to parent `pi.appendUsage({ kind: "subagent", ..., note })` when available on Pi 1.8.0+ while remaining backward-compatible with Pi 1.7.0 (T795).
- Classify child session `stopReason` (`error`/`aborted`) accurately, exempt `continue`/`playbook` in `validateBrief` with partial-brief synthesis, persist `bot_wait` `projectDir`, settle `wait.deadline_expired`, add `/wait cancel`, and mark read-only tools `readOnlyHint: true` (T790a).

## 0.1.0

- Initial release of `@gyoungwe/pi-bots` as a pure Pi extension package.
- Bot definition parsing (`agents/*.md`), layered discovery with bundled ID protection, and first-use confirmation.
- Guarded `subagent` dispatch (`single`, `parallel`, `chain`, `continue`) with depth, cycle, rework, concurrency, and token budget limits.
- Child session tools (`contact_supervisor`, `handoff_report`), main session `handoff_candidates`, `bot_roster`, and `/bot` commands (`list`, `use`, `ask`, `run`).
- `pi-core:memory.context` branded identity responder and Pi-free `@gyoungwe/pi-bots/store` read-only subpath export.
- Research items ledger (`items.json`) with optimistic locking (`VersionConflictError`), `item_open`/`item_update`/`item_note`/`item_close`/`item_list`/`item_show` tools, `/items` & `/item answer` commands, and headless `contact_supervisor` fallback.
- One-shot waits (`waits.json`) with `bot_wait` tool, internal event matching (`compute.job_finished`, `handoff.completed`, `zotero.item_added`, `knowledge.changed`), and automatic `handoff.completed` emission.
- Read-only `bot_propose` draft tool and user-confirmed `/bot create` command with protected bundled ID enforcement.
- Structured `handoff_report.steps` and `expectedSteps` validation and `stepsSummary` completeness reporting.
