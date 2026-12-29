# @gyoungwe/pi-inquiry

The workspace Inquiry ledger for Pi: questions, attempts, artifacts, findings, decisions and
artifact reruns in one SQLite file (Node 22+ `node:sqlite`), with byte-level CAS, readback and an original
backup.

**1.0.1** (released alongside `Drone v0.35.0`, tag [`pi-inquiry-v1.0.1`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-inquiry-v1.0.1)) is a pure Pi extension: no plugin manifest, Desktop runtime, UI or Plugin API dependency. See [CHANGELOG](CHANGELOG.md).

## Install and configure in plain Pi

Packages in this repository are distributed as GitHub Release tarballs (not on the public npm registry). Peer dependency: `@earendil-works/pi-coding-agent` `>=1.1.0 <2.0.0` (Pi `1.7.0+` recommended).

```sh
gh release download pi-inquiry-v1.0.1 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-pi-inquiry-1.0.1.tgz'
pi install ./gyoungwe-pi-inquiry-1.0.1.tgz
```

Or download `gyoungwe-pi-inquiry-1.0.1.tgz` from the [GitHub Release](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-inquiry-v1.0.1) and run `pi install /path/to/gyoungwe-pi-inquiry-1.0.1.tgz`. Drone `v0.35.0` bundles this release automatically.

| Setting (`pi-inquiry.*`) | Environment | Default |
|---|---|---|
| `dir`: ledger directory (must exist) | `PI_INQUIRY_DIR` | `<project>/.pi/pi-inquiry` |

Writes go to project data, so they need a trusted project (`ctx.isProjectTrusted()`) and an
interactive UI: every reservation, metadata write and SQLite replacement is confirmed with
`ctx.ui.confirm`. The ledger is never created by a read.

**Migration from 0.x.** 0.x kept the ledger in `<project>/runs/.drone-inquiry`. 1.0 reads that
directory in place until the first write tool call, which asks once and then moves it to
`.pi/pi-inquiry` with a single rename (no copy) and points the binding's `binaryPath` at the new
directory. The ledger file, its `.bak` original and the binding move unchanged.

## Entries

| Entry | What it is |
|---|---|
| `dist/index.readonly.mjs` | Read-only entry: `inquiry_read`. Imports no write or process API (checked by `build:check`). A Drone bot session selects it with `"extensions": ["dist/index.readonly.mjs"]`. |
| `dist/index.mjs` | Full entry: the six write tools, the harness topics and the `pi-inquiry:record` responder. |
| `dist/lib.mjs` (package `"."`, types `src/lib.ts`) | Library: `InquiryService`, storages, lineage, provenance, workspace layout, event projector and record types. Registers nothing. |

Pi loads both entries by default; they register different tools and share no memory (the ledger
on disk is the shared state).

## Tools

All tools are `exposure: "deferred"` in namespace `domain.research-planning`. In plain Pi enable
`tool_search` (`"defaultTools": ["+tool_search"]` or `--tools +tool_search`), or pair with
`drone-harness` to activate the domain automatically.

| Tool | Annotations | Purpose |
|---|---|---|
| `inquiry_read` | read-only | `status`, `snapshot`, `listDecisions`, `pendingReruns`, `cleanupDryRun`, `artifactProvenance` (`id`), `planPromotion` (`taskId`, `runId`), `inspect` |
| `inquiry_bind` | write | bind the ledger directory and take the writer lease |
| `inquiry_record` | write | `kind` artifact/finding/question/attempt/decision + `record` (projectId defaults to the ledger's) |
| `inquiry_decision` | write | revoke/confirm/review (with `reason`) or associate `artifactIds` |
| `inquiry_rerun` | write, open-world | `submit` an artifact rerun or `collect` a submitted one |
| `inquiry_promote_run` | write | move a reviewed run into `results/` and merge `results/index.json` |
| `inquiry_recover` | write, destructive | `reconcile` an interrupted write by SHA, or `restoreOriginal` |

0.x had one `inquiry_write` tool with 15 actions (about 4.1k tokens). The host pipeline actions
(`drainHostEvents`, `recordComputeEvent`, `recordTaskTerminal`, `recordLocalExecution`,
`markRerunRunning`, `completeRerun`) are gone from the model's view: events arrive on topics
and reruns complete through `collect`.

## Contract for Drone and other consumers

**Tool results.** `details` is `{ v: 1, ...result }` and the text content is the same JSON.
Write results are `{ v, value, authority: "plugin-asserted-or-imported" }`; `inquiry_bind` returns
`{ v, bound, projectId, existingData? }`; `inquiry_read status` returns `{ v, state:
"needs-binding" | "bound" | "needs-recovery", projectId, unavailable: ["rerun-executor"?],
rerunTool: "compute_rerun", hostEvents?, ... }`.

**Events (`pi.events`).** The full entry subscribes on every `session_start` (so `/reload`
re-subscribes). In plain Pi nobody publishes the host topics and the ledger holds only what tools
wrote.

| Topic | Payload v1 | Behaviour |
|---|---|---|
| `pi-inquiry:host.compute` | `{ v: 1, event }`, `event` as 0.x `inquiry.compute` (`id`, `jobId`, `type`, `at`, `projectId`, `artifacts?`, …) | Buffered in memory as a deep-frozen copy (256 events / 1 MiB); projected into the ledger inside the next approved `inquiry_record`/`inquiry_decision` transaction. |
| `pi-inquiry:host.task-terminal` | `{ v: 1, event }` (`id`, `taskId`, `runId?`, `status`, `manifest?`, `projectId`) | Same. A terminal task run is what `planPromotion` promotes. |
| `pi-inquiry:host.local-execution` | `{ v: 1, event }` (`id`, `toolName`, `codeFingerprint`, `parameters`, `runProvenance`, `outcome`, `projectId`) | Same. |
| `pi-inquiry:host.decision` | `{ v: 1, event }` (`id`, `kind`, `summary`, `basis?`, `affectedArtifactIds?`, `projectId`) | Same. |
| `pi-inquiry:record` (request) | `{ v: 1, kind: "question" \| "attempt" \| "finding", record, signal?, reply(Promise) }` | Answered synchronously by the full entry; the write runs under Inquiry's own session context (its UI approves, its trust and cwd apply; a `context` field in the payload is ignored) and resolves `{ v: 1, projectId, authority }`. It rejects when the workspace is not bound. Nobody answering means pi-inquiry is not loaded. |

`event.projectId` must equal the bound ledger's `projectId` (by default the canonical workspace
path; see `status`). Unknown `v` is ignored; malformed events are counted in
`status.hostEvents.droppedMalformed`. Events are asserted data, not execution proofs.

**Sender risk.** `pi.events` carries no sender identity: any extension loaded in the same session
can publish `pi-inquiry:host.*`, and its events are projected with the next approved write (the
dialog shows the new ledger SHA, not the events). Inquiry cannot tell them apart. A harness that
relies on these records should (1) load third-party extensions only in sessions whose Inquiry
facts it does not trust, or load just `dist/index.readonly.mjs` there, and (2) audit each
`pi-inquiry.fact` entry against the event ids it published itself, treating any other id as
forged.

**Session entries.** After host events are projected, the full entry appends
`pi.appendEntry("pi-inquiry.fact", { v: 1, kind: "host-events", projectId, events: [{ topic, id }] })`.

**Rerun.** Plain Pi has no rerun executor; `inquiry_rerun` fails with a message naming the
`compute_rerun` tool. When `ctx.tools` contains `compute_rerun` (Drone's harness registers it),
Inquiry calls it with `ctx.executeTool()`, so Pi's permission checks apply:

- `{ v: 1, action: "submit", provenance }` → details `{ v: 1, jobId }`;
- `{ v: 1, action: "collect", rerun }` → details `{ v: 1, artifact }` or `{ v: 1, error }`.

**Library.** The `"."` export is the domain API listed under Entries; its types resolve without
any unpublished package.

## Research Ledger v2 (`research_ledger` / `research_ledger_read`)

Stored at `<workspace>/.pi/drone/inquiry/research-ledger.json` with lossless `schemaVersion: 1 -> 2` read compatibility:

- **Active scope (`set_scope`) & dual-axis drift**: Monotonically increments `activeScope.scopeVersion`, scans bounded workspace metadata tables (`<= 32` files, depth `<= 2`), and computes bounded hybrid file digests (`<= 8 MiB` full SHA-256; `> 8 MiB` 64 KiB head+tail `bounded_header` with symlink/FIFO confinement). Evaluates `fileFreshness` (`fresh` / `stale_file` / `missing_file` / `untracked`) orthogonally to `scopeStatus` (`aligned` / `scope_drift` / `waived` / `unscoped`), auto-invalidating human review checks on file or scope changes and injecting `[DRIFT_GUARD]` warnings into context summaries.
- **Privilege-separated `EvidenceFourFacts`**: Independently tracks `execution`, `artifact` (filesystem-derived only), `domainCheck` (requires verified passed null check for `signal`), and `explanation` (`draft` | `caveated` | `deferred`). Agent tool inputs cannot forge `artifact`, `humanReview`, or `scopeWaiver`.
- **Deterministic zero-LLM auto-capture**: Passively captures `deliver_files` (`drone:files-delivered/v1`), scientific execution runs, and trusted `analysis`/`review` receipts (`pi-bots:bot.receipt/v1`, `pi-bots:handoff-recorded/v1`) into at most one idempotent draft finding per turn in trusted project workspaces, yielding automatically when the model calls `research_ledger(record_finding)`.
- **Host-only library helpers**: `applyHumanReview` and `applyScopeWaiver` are exported from the `"."` library entry (`dist/lib.mjs`) for host UI RPCs and are unreachable from the agent tool schema.

## Development

`npm run check` runs the typecheck, build check (hashes plus the read-only import guard), build,
tests and a clean tarball install that loads both entries through Pi's resource loader and
type-checks a TypeScript consumer of the library. `npm run smoke:pi-cli-extensions` at the
repository root calls `inquiry_read` through the real Pi CLI and checks that a session filtered to
the read-only entry has no write tools.
