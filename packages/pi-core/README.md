# @gyoungwe/pi-core

**1.1.0** (released alongside `Drone v0.35.0`, tag [`pi-core-v1.1.0`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-core-v1.1.0)) adds the structured `pi-core:ask/v1` host-claim contract and TUI questionnaire fallback for
`ask_user`, restores `set_status` and `todo` compaction reminders (`todo-reminder`), and adds
bidirectional memory provenance (`sources`, `by_source`, `findMemoriesBySource`). See
[CHANGELOG](CHANGELOG.md).

Task authorization and progress for long jobs, structured questions to the user, the session
task list, and long-term memory in two layers (project and global). Works in plain Pi; Drone
loads the same package and adds its harness through the topics below.

## Project goals

On each `before_agent_start`, the full entry checks `ctx.isProjectTrusted()` and reads
`<cwd>/.pi/project-space.json` directly, without a host project roster. For example,
`{"v":1,"goal":"Prepare figures","items":[{"id":"a","title":"Label axes","status":"todo","updatedAt":1}]}`.
The `drone-project-space` prompt section contains the goal and up to eight open items
(in progress first, then pending), including completion criteria, within 1,200 characters.
Missing, invalid or symlinked files are ignored. The read-only bot entry does not add this section.

## Install and configure in plain Pi

Packages in this repository are distributed as GitHub Release tarballs (not on the public npm registry). Peer dependency: `@earendil-works/pi-coding-agent` `>=1.9.0 <2.0.0` (uses Pi 1.9 `systemPromptOptions.sections` to preserve Prompt Cache).

```sh
gh release download pi-core-v1.1.0 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-pi-core-1.1.0.tgz'
pi install ./gyoungwe-pi-core-1.1.0.tgz
```

Or download `gyoungwe-pi-core-1.1.0.tgz` from the [GitHub Release](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-core-v1.1.0) and run `pi install /path/to/gyoungwe-pi-core-1.1.0.tgz`. Drone `v0.35.0` bundles this release automatically.

Everything works without configuration. Optional settings (`~/.pi/agent/settings.json` or
`.pi/settings.json`); environment variables win over settings:

| Setting `pi-core.*` | Environment | Default | Meaning |
|---|---|---|---|
| `replyLanguage` | `PI_CORE_REPLY_LANGUAGE` | English | `zh` adds Chinese to pi-core's own messages. |
| `containerRuntime` | `PI_CORE_CONTAINER_RUNTIME` | none | A registered container runtime; `/pi-core-example analysis` needs one. |
| `summaryModel` | — | unset | Lightweight `provider/model` for a trusted turn’s optional proposal. Review with `/memory-review`, choose project, global or discard. The synchronous `pi-harness:summary-model/v1` request (`{ v: 1, answer({ summaryModel }) }`) takes precedence over this setting. Without a usable model, proposals contain redacted, length-limited conversation text and the UI explains this once per session. |
| `summaryTimeoutMs` | — | 90000 local/LAN, 20000 remote | Proposal summary timeout in ms. Without it, `summaryModel` endpoints on loopback, RFC1918 or `100.64.0.0/10` (CGNAT/EasyTier) get 90 s and others 20 s. Values outside 1000–600000 are ignored. |
| `globalMemoryDir` | `PI_CORE_GLOBAL_MEMORY_DIR` | `<agentDir>/pi-core/memory` | Global memory directory. |

The 0.x names `DRONE_REPLY_LANGUAGE` and `DRONE_CONTAINER_RUNTIME` are
still read when the new name is unset, with a warning; they go away in 2.0. `DRONE_KNOWLEDGE_DIR`
is no longer read: the Vault binding comes from pi-knowledge (`pi-knowledge:read`).

Trusted turns append tool metadata as `pi-core.observation.v1` without raw commands or output. With a configured summary model, `agent_end` can append a `pi-core.memory-proposal.v1` draft. Review the latest pending draft with `/memory-review`. Confirmation verifies the written body and title before appending `pi-core.memory-resolution.v1`. Cancel leaves the draft pending. The read-only entry injects all permitted bodies into `systemPromptOptions.sections["pi-core"]`, so large memory collections consume more context.

The package root exposes `importObservations(location, source, rows)` for an offline migration. Use a stable source identifier per layer and project. Repeating an identical batch verifies existing files, while conflicting files stop the import. `projectMemoryCount(path)` previews a project move and `copyProjectMemories(source, target)` copies and verifies entries without overwriting conflicting content.

Data: project memory in `<project>/.pi/pi-core/memory/` (trusted projects only), global memory in
`<agentDir>/pi-core/memory/`. On the first session start the 0.x directories `<project>/.pi/memory/`
and `<agentDir>/memory/global/` are **copied** (never moved): nothing is overwritten (a taken name
gets `-migrated`), an entry already present is not copied twice, every entry is checked by digest
before `.migrated.json` is written, and the old directories stay for rollback.

## Entries

| Entry | What it is |
|---|---|
| `dist/index.mjs` | Full entry: `todo`, `todo-reminder` compaction hook, `memory_save`, project-space context, the commands, and memory migration. |
| `dist/index.readonly.mjs` | Read-only entry: `ask_user`, `set_status`, `workbench_status`, the bulk durable memory block in the system prompt (with host dedup guard), and `memory_save` limited by the session identity (reads and writes follow `access`; with no identity it only reads). No other write tool. Bot child sessions select it with `"extensions": ["dist/index.readonly.mjs"]`. |
| `dist/lib.mjs` (package `"."`) | Library for hosts: the memory API below and the contract types. Registers nothing and needs no Pi session. |

## Tools

All tools set `namespace: { name: "pi-core" }`. Core tools stay `direct` (plain Pi keeps `tool_search` off), while `set_status` uses `defaultActive: false` and `workbench_status` uses `deferred`.

| Tool | Entry | Hints / exposure | Used for |
|---|---|---|---|
| `todo` | full | not read-only, `direct` | The task list (full replace). Replaces 0.x `workbench_plan`/`workbench_todo`. |
| `memory_save` | full, read-only | not read-only, `direct` | Long-term memory (`save`/`read`/`by_source`/`forget`/`undo`) with optional structured `sources`; `target: "workbench"` keeps a note for this session only (0.x `workbench_memory_save`). From the read-only entry, writes need a `pi-core:memory.context` identity and its `access`; without one only `read` and `by_source` work. When both entries load, the full entry's copy is used. |
| `ask_user` | read-only | read-only, `model-only` | Structured single/multi/preview/text questions with recommendations: host synchronous claim on `pi-core:ask/v1`, TUI `ctx.ui.custom` questionnaire fallback, or `ctx.ui` select/input; no UI means `cancelled`. |
| `set_status` | read-only | read-only, `direct`, `defaultActive: false` | Live user-visible status updates (`plan`/`update`/`summary` and 11 phases); calls `ctx.ui.setStatus("pi-core", status)` when UI is available. |
| `workbench_status` | read-only | read-only, `deferred` | The session task list and notes. |

Removed: `deliver_files` (Drone's harness provides it), `workbench_plan`,
`workbench_todo`, `workbench_memory_save`, and the retired `task_*` workbench tools.

Commands: `/pi-core-doctor` (JSON report of host version, tools, commands) and
`/pi-core-example [knowledge|research|analysis|evidence] [--run <question>]`. `/drone-doctor` and
`/drone-example` still work with a warning until 2.0.

## Memory

Each entry is a Markdown file with frontmatter `name`, `description`, `type`
(`user`/`feedback`/`project`/`reference`; `memory_save` writes `user`/`feedback`), optional
`author`, `claim` (`fact`/`judgment`; new entries default to `judgment`, entries without a claim
are unverified judgments), and optional `sources` (single-line JSON array of up to 16 `{kind, ref, label?}`
links with `kind` in `doi|zotero|wiki|handoff|artifact|url|note`; omitted when empty so older entries
stay byte-identical). `MEMORY.md` is the generated index; `.history.jsonl` keeps the last 200
revisions (full before/after text) for undo. `reference` entries may carry `host: <ssh-alias>`
(`/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`, the pi-lab-tools alias) so laptop, HPC and cloud paths never
mix; any other value is dropped on read and refused on write.

Prompt injection is tiered per session: `user`/`feedback` bodies are always inline; `project`/`reference`
switch to a tag-escaped index generated from the parsed active entries (never the on-disk `MEMORY.md`)
once their rendered size exceeds 6,000 chars, and switch back only at ≤ 4,500 chars (hysteresis, kept
per session so the frozen Pi 1.10 prompt never flaps). `memory_save` action `"list"` pages body-free
summaries (`type`, `host`, `cursor`, `limit` ≤ 50) for on-demand recall.

`/memory-groom` previews closed-set suggestions (`merge` / `supersede` / `compress`) computed
deterministically from the entries; it never writes. `/memory-groom apply <layer> <id> <baselineHash>`
(or the library `groomApply`) applies one item as the user after re-checking every file hash under the
directory lock; user-protected entries (`edited: user`, hand edits, unknown origin) are never touched.
After two idle minutes following a turn, pi-core suggests running it once per session.

On `session_start` the full entry books pi-lab-tools background jobs that finished while no session
was open (local jobs under the project, remote jobs started by a session of this project) into
`<agentDir>/pi-core/journal/<projectId>/jobs.jsonl` — idempotent, read-only on pi-lab-tools,
symlink/escape-checked, never inside the project tree.

Authors never come from tool parameters. The author is the session identity from
`pi-core:memory.context`; without one (plain Pi) entries have no author. Rules: the user may change
every entry; anyone else only entries with the same author that were not edited by hand (the file no
longer matches its last revision). A same-named entry of someone else is never overwritten; the new
one gets `-2`, `-3`, …. Undo: the user may undo any revision, others only their own, and only while
the entry still matches that revision. Layer: `layer` parameter, else the identity's `defaultLayer`,
else project.

## Contract with Drone

### Events (`pi.events`)

| Topic | Direction | Payload | Nobody answers |
|---|---|---|---|
| `pi-core:ask/v1` | request, pi-core → host | `{v:1, sessionId, toolCallId, title?, kind?, questions, signal?, claim(), reply(response)}`; first synchronous `claim()` wins and resolves asynchronously via `reply({kind:"answer", mode?, answers})` or `reply({kind:"cancel"})` (optional brand `Symbol.for("@gyoungwe/pi-core/ask-response@1")`). | Immediately falls back to TUI `ctx.ui.custom` or sequential `ctx.ui.select`/`input`. |
| `pi-core:memory.context` | request, pi-core → harness | `{v:1, sessionId, cwd, reply}`; answer `{[Symbol.for("@gyoungwe/pi-core/memory-context@1")]: true, v:1, author:"bot:<id>", defaultLayer?, access?:{project?,global?: "off"\|"read"\|"readwrite"}}` (may be a Promise). More than one answer, a missing brand, or an author other than `bot:<id>` means no identity. | No identity. |
| `pi-core:journal.reconciled` | pi-core → subscribers | `{v:1, projectPath, projectId, added: JournalJobRow[]}` after `session_start` booked finished jobs. | — |
| `pi-core:memory.groom.preview` / `.suggested` | pi-core → subscribers | `{v:1, projectPath, previews}` from `/memory-groom`; `{v:1, projectPath, applicable}` from the idle nudge. | — |
| `pi-core:memory.changed` | pi-core → subscribers | `{v:1, action:"save"\|"forget"\|"undo", layer, file, actor, claim, revisionId, hash, renamed?, sessionId, projectPath?}` — never the entry text. | — |

### Trust on the bus

Every extension in the process shares `pi.events`, and `Symbol.for` brands are a namespace tag, not
a secret. pi-core freezes its requests and their `reply` (a listener cannot swap or shadow it),
refuses several answers and sends `pi-core:memory.changed` as deep-frozen copies, so a third
extension can block an identity or a read check over the bus, never take one over, and cannot edit
the announcement other listeners see.

`pi-core:task.authorized` is **a claim, not a grant**: any extension can emit one with `writeRoots:
["/"]`. A harness that opens writes on the payload alone gives every extension unconfirmed write
access. The harness must:

- honour it only for a `ctx.ui.confirm` the harness itself rendered for that session and the user
  answered "yes" moments before, with every `writeRoots` entry equal to one of the `- <root>` lines
  that dialog listed (compare whole lines, not substrings: `"/"` occurs in any path);
- clamp the roots to its own policy (project, trust) and never widen an earlier grant from a new event;
- accept `authorization: null` from anyone (forging an end only takes rights away).

The library below acts as **the user** and checks nothing. Only the host main process may call it,
on a user action; never expose it as a tool or forward model or extension requests to it. No pi-core
tool reaches it, and an extension that imports it gains nothing it could not do with `node:fs`.

The 0.x topics `drone:task-read-check`, `drone:task-write-consent`, `drone:decision-record/v1` and
`drone:context-evicted` are gone. The task runtime still shares its registry with pi-research and
pi-knowledge 0.x over `drone:runtime/v1`, `drone:task-runtime/v1`, `drone:acceptance-verifier/v1` and
`drone:tool-manifest/v1`; those go when the last of them moves off.

### Session records and messages

- `pi.appendEntry("pi-core.workbench", {v:1, todos, memory, updatedAt})`: the session Workbench.
- `pi.sendMessage({customType: "pi-core.task-status", display: true, content, details:{v:1, operational, reportId, command, taskView, taskStorage}})`:
  the task card. Drone renders it from `taskView` (tasks, milestones, actions, revision). Sent only once a task exists.
- `customType: "todo-reminder"` (hidden context message injected once after `session_compact` when `todo` has items, `details:{v:1, todos}`).
- `customType: "pi-core.task-context"` (hidden context) and `"pi-core.task-continue"` (hidden automatic continuation, `details:{v:1, taskId, nonce}`).
- Task checkpoints keep their 0.x entry types (`drone-task-session-v1`, …) so existing sessions restore.

### Tool results (`details`)

`todo`: `{v:1, todos}`. `memory_save`: `{v:1, target, action, layer, file, actor, claim, revisionId, hash, renamed?}`,
read `{v:1, action:"read", target, layer, file, entry}`, list `{v:1, action:"list", target, layer, total, cursor, nextCursor, entries: MemorySummary[]}`, by_source `{v:1, action:"by_source", target, layer, sourceRef, sourceKind?, matches}`, workbench `{v:1, action:"save", target:"workbench", memory}`.
`ask_user`: `{v:1, title?, cancelled, reason?, mode?, questions?, answers:{[id]:{values, labels, indices, customText?, note?, optionNotes?, recommendation?}}}`.
`set_status`: `{v:1, status, phase, uiOnly:true, kind?, detail?, next?}`. `workbench_status`: the Workbench record.
`task_*`: `{v:1, operational:true}` with the report as JSON text.

### Library (`import … from "@gyoungwe/pi-core"`)

Every function takes `{layer: "project"|"global", projectPath?, globalDir?}` (`projectPath` is
required for `project`), runs synchronously in the host's process and acts as the user:

| Function | Returns |
|---|---|
| `listMemories(location)` | `{v:1, layer, dir, entries: MemoryEntryView[]}` |
| `readMemory(location, file)` | `{v:1, layer, entry: MemoryEntryView \| null}` |
| `saveMemoryAsUser(location, {type, name, body, description?, claim?, sources?, file?})` | `MemoryChange`; with `file` it edits that entry (keeps its author), without it creates a new one |
| `forgetMemoryAsUser(location, file)` | `MemoryChange \| null` |
| `undoMemoryRevision(location, revisionId)` | `MemoryChange` |
| `memoryHistory(location, file?)` | `{v:1, layer, revisions: MemoryRevision[]}` (newest last) |
| `findMemoriesBySource(location, {ref, kind?})` | `{v:1, layer, matches: MemoryEntryView[]}` |
| `listMemorySummaries(location, {type?, host?, cursor?, limit?})` | `{v:1, layer, total, cursor, nextCursor, entries: MemorySummary[]}` (active entries, no bodies) |
| `groomPreview(location, {limit?})` | `{v:1, layer, suggestions: GroomSuggestion[]}`; read-only |
| `groomApply(location, {id, baselineHash})` | `{v:1, applied, id, action, affectedFiles, revisionIds, changes}`; throws `MemoryGroomError` with `code` `BASELINE_HASH_MISMATCH` / `USER_PROTECTED` / `GROOM_INVALID` |
| `buildMemoryProposalData({title, content, basis, userQuote?, sourceSessionId?, sourceProjectCwd?, suggestedType?, suggestedLayer?, host?})` | `pi-core.memory-proposal.v1` entry data; throws `PROPOSAL_REJECTED` on secrets/tags/bad host |
| `resolveMemoryProposal({proposal, choice, projectPath, …})` | throws `SOURCE_PROJECT_MISMATCH` when a project accept targets another project than `proposal.sourceProjectCwd` |
| `reconcileOfflineJobs({projectPath, agentDir?, sessionId?})` / `readJobJournal(projectPath, agentDir?)` | Track 3 job booking and its rows |
| `usageStatsPath(agentDir?)` | `<agentDir>/drone/usage-stats.json` (defaults to `~/.pi/agent/drone/usage-stats.json`) |
| `readUsageStats(filePath?, maxEntries?)` | `{version:1, skills, tools, ui}` aggregate usage counters (rejects symlinks) |
| `recordUsageStat(category, name, options?)` | Atomically increments `skills` / `tools` / `ui` counter (`0o600`, lockfile, bounded cap, zero prompts/paths) |

`MemoryEntryView` is `{file, name, description, type, body, author, claim, sources, host, externallyModified, editedByUser, hash}`;
`MemoryChange` is the `pi-core:memory.changed` payload without `sessionId`/`projectPath`. Entries the
library writes are read by `memory_save` and the other way round.

## What plain Pi does not have

No harness: no bot identity (entries have no author), no ledger of memory changes, no
`set_status`/`deliver_files`, and Vault deliverables only when pi-knowledge answers
`pi-knowledge:read`. Drone's automatic observation memory stays in Drone's harness.

`npm run check` runs the typecheck, build (in the read-only entry only the memory store modules may import write APIs, and no module may import process APIs),
tests and a clean tarball install through Pi's loader. `npm run smoke:pi-cli-extensions` at the
repository root installs the package with the real Pi CLI, calls `workbench_status` and checks
that a read-only session has no `todo`.
