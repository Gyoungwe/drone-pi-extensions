# Changelog

## 1.4.0 (2026-12-29)

- Upgraded the workspace research ledger to `schemaVersion: 2` (lossless v1 read compatibility) with `set_scope`, bounded hybrid SHA-256 / `bounded_header` file digests, orthogonal file-freshness vs. scope-drift evaluation, and `[DRIFT_GUARD]` context warnings (Item #688).
- Added privilege-separated `EvidenceFourFacts` (`execution`, `artifact`, `domainCheck`, `explanation`) and host-only library helpers `applyHumanReview` and `applyScopeWaiver` with automatic review invalidation on file or scope drift (Item #688).
- Added deterministic zero-LLM auto-capture (`research-ledger-auto-capture.ts`) for delivered artifacts, scientific runs, and verified `analysis`/`review` bot receipts with trusted-workspace confinement and per-turn yield/dedup (Item #688).

## 1.3.0 (2026-12-26)

- Added the `research_ledger` and `research_ledger_read` tools for structured hypothesis, finding, and verbatim citation-grounding ledger tracking in pure Pi sessions (#642, #218).
- Implemented the three-stage deterministic citation-grounding verification engine (`citation-grounding.ts`) with exact/normalized/fuzzy quote checks and minimum quote-length enforcement (#642, #218).
- Added bounded (`<=1200` chars) anti-repeat context injection and the M4 compaction summary bridge in `index.ts` so verified hypotheses, dead-end attempts, and grounded findings survive session compaction without re-running failed paths (#642, #218).

## 1.1.4 (2026-12-08)

- Hardened SQLite storage PRAGMA configuration, pruned unused event-schema exports, and pre-split `service.ts` into `service-helpers.ts` (T891, #158, #159).

## 1.1.3 (2026-12-08)

- Added explicit JSON Schema definitions for `inquiry_record` tool parameters to improve local model tool-calling reliability (T887, #156).

## 1.1.2

- Migrated the extension runtime and read-only entry to Node 22+ native `node:sqlite`, retiring `sql.js`, `wasm-storage.ts`, and bundled `sql-wasm.{cjs,wasm}` artifacts (Wave U1, #249).

## 1.1.1

- Slimmed build artifacts with shared esbuild/JSON Schema helpers and hardened ledger/provenance symlink and atomic-write guards (T841, #150).

## 1.0.1 (unreleased)

- Switched all tools to `namespace: { name: "domain.research-planning" }` and `exposure: "deferred"` (T768e / T774); plain Pi users enable `+tool_search` or pair with `drone-harness`.

## 1.0.0 (unreleased)

- Host events (`pi-inquiry:host.*`) are buffered as deep-frozen copies, so neither the publisher nor a later listener can change what the next approved write projects (T750).

Breaking: the package is now a pure Pi extension (T737).

- Removed the plugin manifest, the managed Desktop runtime (`dist/runtime.mjs`), the UI, the
  `./host`, `./runtime`, `./domain`, `./native` and source subpath exports, the P5 fact owner and the
  Plugin API dependency. The library is the `"."` export (`dist/lib.mjs`, types `src/lib.ts`,
  which no longer reference the unpublished `@gyoungwe/node-runtime`).
- Two entries: `dist/index.readonly.mjs` (`inquiry_read`) and `dist/index.mjs` (write tools).
- `inquiry_write` is split into `inquiry_bind`, `inquiry_record`, `inquiry_decision`,
  `inquiry_rerun`, `inquiry_promote_run` and `inquiry_recover`; host pipeline actions are no longer
  model-facing. `inquiry_read` takes flat parameters instead of `{ request }`.
- Host events arrive on `pi-inquiry:host.*` topics and are projected with the next ledger write;
  projections are recorded as `pi-inquiry.fact` session entries.
- Reruns run through the harness `compute_rerun` tool via `ctx.executeTool()`; without it the
  error says so.
- Other extensions record through the `pi-inquiry:record` request topic; the write is approved in
  Inquiry's own session context, never in one carried by the payload.
- Ledger directory: `<project>/.pi/pi-inquiry` (or `pi-inquiry.dir` / `PI_INQUIRY_DIR`); a 0.x
  `runs/.drone-inquiry` is read in place and moved on the first write; a move interrupted before the
  binding update is finished on the next write. Writes need a trusted project.
- Run promotion now works in plain Pi through a workspace file port with per-move approval.
- Tool `details` carry `v: 1`; tools declare `annotations`, `namespace` and `exposure: "direct"`.
