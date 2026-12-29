# Changelog

## [1.7.4] - 2026-12-29

- Added structured `WORKSPACE_UNTRUSTED` guidance to `workbench_status` and durable `memory_save` read/write paths when running in an untrusted workspace (Item #690 Stage 1B, #227).

## [1.7.3] - 2026-12-27

- Synced tightened `Basic`/`Bearer` credential redaction rules in `node-runtime/scrub-secrets` from `Drone` so benign technical and scientific rules (such as `"Basic visualization defaults"`) are allowed by `validateMemoryWrite()` while real Base64/Authorization/Bearer credentials remain strictly blocked.

## [1.7.2] - 2026-12-27

- Fixed `drone:memory-conflict/v1` contract (`v: 1`, `layer: "core_profile"` for locked Core Profile conflicts, `existingFile` for Layer 1 conflicts) and exported `demoteCoreProfileItem` with write-first compensation, YAML scalar quoting, and lock preservation (Item #656).
- Hardened memory storage with case-insensitive reserved filename blocking, NFC normalization, CJK bigram `groom` merging, Windows `fchmodSync`/`windowsRetry` guards, and synced quoted-Bearer `scrub-secrets` redaction (Item #656).

## [1.7.1] - 2026-12-27

- Checked both global and project `core-profile.md` `locked: true` rules during automatic observation writeback via normalized Latin token, CJK bigram, and bidirectional override-cue matching, routing conflicts to `L3_CONFIRM` (`touches_locked_rule`) without mutating locked rules (Item #650).
- Emitted sanitized `drone:memory-conflict/v1` events on `L3_CONFIRM` observation conflicts with subscriber error isolation and suppressed non-conflict `strict_approval` emissions (Item #650).
- Included `.test.ts` suites in `@gyoungwe/pi-core` workspace Vitest config so `observation-locked-conflict.test.ts` and lifecycle suites run under `npm test` (Item #650).

## [1.7.0] - 2026-12-27

- Added 4-layer memory storage with Core Profile `<=30` capacity cap and Layer 2 `.archive.jsonl` cold archive (#220).
- Added L1–L3 risk router with `locked` decoupling and strict session Prefix freeze semantics (#220).
- Added Reply-Only sleep consolidation lifecycle (#220).

## [1.6.1] - 2026-12-26

- Relaxed memory observation summary timeout to 90s for local/LAN/EasyTier/CGNAT endpoints and enforced `[1000, 600000]` ms bounds validation (#213).
- Explicitly enforced `0600` file permissions in `fs-atomic` writes (#212).

## [1.6.0] - 2026-12-25

- Added strict chronology anchors (`sentAt`, `eventOrDueDate`, `completedAt`, `savedAt`) and PM-474 strict three-state extraction semantics (#210).
- Consolidated access-frequency statistics into single SQLite transactions and introduced three-tier circadian sleep hygiene (#210).
- Added PM-508 atomic merge with exact rollback and full-path symlink escape protection (#210).

## 1.5.0 (2026-12-16)

- **Hysteresis tiered injection**: `user`/`feedback` stay inline; `project`/`reference` switch to a tag-escaped index built from parsed active entries above 6,000 chars and back at ≤ 4,500 (tier kept per session in the Pi 1.10 prompt cache, so no flapping); `memoryIndexPrompt` no longer reads `MEMORY.md` from disk.
- **`memory_save(action:"list")` + `listMemorySummaries`**: paged, body-free active summaries filtered by `type`/`host`; bots see only their own, the user's and author-less global entries.
- **`reference` `host` dimension**: optional SSH-alias frontmatter (strict identifier check, refused on other types, dropped when tampered); `project` guidance now asks for the organism/tissue/condition it applies to.
- **Deterministic proposals**: `basis: "ask-user-confirmed"`, `sourceSessionId`, `sourceProjectCwd`, `host` on proposals; `buildMemoryProposalData` runs the write guard; `resolveMemoryProposal` refuses project accepts into another project (`SOURCE_PROJECT_MISMATCH`); observation proposals carry their source session/project.
- **Track 3 offline job booking**: `session_start` books finished pi-lab-tools jobs into `<agentDir>/pi-core/journal/<projectId>/jobs.jsonl` (idempotent, symlink/escape-checked, secrets redacted, never in the project tree) and emits `pi-core:journal.reconciled`.
- **Track 4 `/memory-groom`**: closed-set `merge`/`supersede`/`compress` preview with per-file baselines and diffs, never writes; `groomApply` re-derives the suggestion by `id` under the directory lock, refuses drift (`BASELINE_HASH_MISMATCH`) and user-protected entries (`USER_PROTECTED`); idle nudge once per session.

## 1.4.3 (2026-12-16)

- **Directory-level short file lock**: Added `memory/lock.ts` (`withMemoryDirLock`, atomic `open("wx")` + PID/timestamp stale-lock reclamation + `try/finally` release) and serialized `save`, `forget`, `undo`, `migrateLegacyMemory`, `copyProjectMemories`, and `.history.jsonl` writes across processes.
- **Persistent `edited: user` frontmatter & prompt-freeze P2 closure**: Persisted `edited: user` in frontmatter on user saves so `isUserProtected` and `prompt-freeze.ts` remain accurate even after 200+ non-user revisions roll out `.history.jsonl`.
- **Main-session pseudo-author**: Replaced ambiguous `null` main-session writes with `MAIN_SESSION_AUTHOR = "session:main"`, eliminated `canModify(null, null)` always-true ambiguity, and preserved backward compatibility for legacy `author: null` files.
- **Credential plaintext purge on `forget`**: Redacted credential-bearing `before`/`after` plaintext in `.history.jsonl` to `[purged: credential redacted sha256:<short>]` on `forget` while preserving audit hashes and normal non-credential `undo`.
- **Cross-repo proposal types & idempotent resolution**: Added `suggestedType`, `suggestedLayer`, and `resolutionKey` (`memory/proposal-meta.ts` + `memory/proposals.ts` + `memory/observations.ts`) with per-layer `.resolved-proposals.json` and `resolvedIdempotencyKeys` checks so duplicate/concurrent resolutions write at most once.
- **Project `.pi/pi-core/.gitignore` auto-generation**: Atomically creates `<project>/.pi/pi-core/.gitignore` (ignoring `memory/`, `.history.jsonl`, `*.lock`) on first project-layer write without overwriting existing user customizations or touching global directories.

## 1.4.2 (2026-12-16)

- **P0-1 Security write gate & fact downgrade gate**: Added `memory/guard.ts` to reject credentials/secrets (Bearer, `sk-`, GitHub tokens, AWS `AKIA`, private key blocks, explicit key/password assignments), abnormal invisible Unicode (zero-width, bidi, Unicode Tag, C0/C1 control chars), and XML/HTML section escape tags or durable-memory markers before disk writes; downgraded `claim: "fact"` to `"judgment"` unless backed by a valid provenance source (`artifact` existing inside project root, `doi`, `url`, `wiki`, or `zotero`); opened all 4 `type` values (`user`, `feedback`, `project`, `reference`).
- **P0-2 Render gate & false-positive fix**: Escaped section tags/markers in `formatBulkEntry`, marked entries without `.history.jsonl` revisions as `[unverified: written outside pi-core]`, and restricted `hasDurableMemorySection` to `DURABLE_MEMORY_MARKER` only.
- **P0-3 UI hand-edit protection**: Protected entries with `actor: "user"` revisions or unverified history in `revisions.ts`/`store.ts` from non-user overwrite or `forget`.
- **P0-4 Precise Track 1/2 mutual exclusion**: Scanned untruncated `toolResult` receipts in `observations.ts` so only successful `target: "durable", action: "save"` suppresses same-turn observation, and normalized whitespace/newlines when deduplicating pending proposals.
- **P0-5 Pi 1.10 session-level memory prompt freeze**: Added `memory/prompt-freeze.ts` so active sessions keep `<pi-core>` byte-identical across cross-session non-user writes while refreshing immediately on `actor: "user"` edits/deletions, trust/access changes, or `session_compact`/`session_tree`/`session_before_switch`.

## 1.2.2 (2026-12-08)

- Hardened command version resolution and rebuilt with consolidated `node-runtime` path-safety and atomic-write helpers (T891, #158, #159).

## 1.2.1

- Slimmed build artifacts with shared esbuild/JSON Schema helpers, hardened atomic memory writes and symlink/path safety (T841, #150).

## 1.1.1

- Allow read-only tools and read-only `bot_wait` / `bio_env_registry` actions before `task_plan` and after `task_reconcile`, while blocking `matchToolFamily` parameter spoofing and `readOnlyHint: false` overrides (T790d).

## 1.1.0 (unpublished)

- `ask_user` adds the `pi-core:ask/v1` structured host-claim contract (synchronous `claim()` + async `reply()`, `ASK_TOPIC`, `ASK_RESPONSE_BRAND`, `preview` questions, structured `recommendation`, `allowCustomText`, `elaborate` mode), a terminal TUI multi-question fallback via `ctx.ui.custom`, and preserves sequential `ctx.ui.select`/`input` and `no-ui` fallbacks (T763 / T776).
- Added read-only `set_status` tool in `dist/index.readonly.mjs` (`StatusToolDetails` exported from `src/lib.ts`; updates `ctx.ui.setStatus("pi-core", status)` when UI is available) (T763 / T776).
- Added `todo-reminder` compaction hook in `dist/index.mjs` (`TODO_REMINDER_CUSTOM_TYPE = "todo-reminder"` exported from `src/lib.ts`): restores active `todo` items once into model context after `session_compact` and warms state on `session_start`/`session_tree` (T763 / T776).
- Added bidirectional memory provenance (B4): optional `sources` (`doi`, `zotero`, `wiki`, `handoff`, `artifact`, `url`, `note`) in frontmatter (byte-identical when absent), `memory_save` `action: "by_source"` (allowed read-only without identity), and `findMemoriesBySource` in `src/lib.ts` (T776).

## 1.0.2 (unpublished)

- The read-only entry registers `memory_save` (the same tool as the full entry), limited by the `pi-core:memory.context` identity: `access` decides each layer, `defaultLayer` applies, and with no identity it only reads (T758).

## 1.0.1

- `memory_save` (save, read, forget) works before a task plan is approved, like `todo`; other writes stay blocked until approval (T755).

## 1.0.0 (unpublished)

- `pi-core:memory.changed` and `pi-core:task.decision` go out as deep-frozen copies, like `pi-core:task.authorized` (T750).

pi-core becomes a pure Pi extension (T738). Breaking changes:

- Removed the Drone managed mode: `plugin.manifest.json`, `./host`, `./memory`, `./tools/*`,
  `dist/managed-runtime.mjs`, the Workbench host runtime and the Desktop UI package (`ui/`, task,
  Workbench and research panels, task message card). No dependency on `@gyoungwe/plugin-api`.
- Two entries: `dist/index.mjs` (task runtime, `todo`, `memory_save`, commands) and
  `dist/index.readonly.mjs` (`ask_user`, `workbench_status`, memory index). `"."` is now the
  library `dist/lib.mjs` (memory API for hosts); `registerPiCore` is gone.
- Removed tools: `set_status`, `deliver_files` (Drone's harness owns them), `workbench_plan`,
  `workbench_todo` (use `todo`) and `workbench_memory_save` (use `memory_save` with
  `target: "workbench"`). `ask_user` is rewritten on `ctx.ui` (about 260 instead of 1.5k tokens);
  its decision-proposal fields are gone.
- `memory_save` gains a global layer, `claim` (fact/judgment), authors from the branded
  `pi-core:memory.context` answer, a revision log with `undo`, and `pi-core:memory.changed`
  receipts. Memory moves to `.pi/pi-core/memory` and `<agentDir>/pi-core/memory`; 0.x memory is
  copied once and checked, the old directories stay.
- Task authorization is one `ctx.ui.confirm`; write authorization changes are announced on
  `pi-core:task.authorized`. Read-back checks use `pi-core:task.read-check`, decisions
  `pi-core:task.decision`, evictions `pi-core:host.context-evicted`, the Vault binding
  `pi-knowledge:read`. No more detection of Drone; no `DRONE_KNOWLEDGE_DIR`.
- Settings `pi-core.{replyLanguage,containerRuntime,taskWorkbench,globalMemoryDir}` with
  `PI_CORE_*` variables; `DRONE_REPLY_LANGUAGE`, `DRONE_CONTAINER_RUNTIME` and
  `DRONE_TASK_WORKBENCH` are read until 2.0.
- Commands `/pi-core-doctor` and `/pi-core-example` (report `schemaVersion` 2); `/drone-doctor`
  and `/drone-example` stay as warned aliases until 2.0.
- Message types `pi-core.task-status`, `pi-core.task-context`, `pi-core.task-continue`; tool
  `details` carry `v: 1`. A turn without any task no longer posts a task card.
- PDF deliverables are read with the bundled pdf.js worker (`dist/pdf-worker.mjs`).
