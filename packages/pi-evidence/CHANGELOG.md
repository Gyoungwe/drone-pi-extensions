# Changelog

## 1.3.3 (2026-12-29)

- Added the `plan-freeze-bridge` event listener (`pi-evidence:plan.freeze/v1`) to persist frozen analysis plans to disk and registered read-only guidance updates (Item #690 Stage 1B, #227).
- Bundled hardened `node-runtime` `fs-atomic` explicit `chmod` permissions (#212).

## 1.2.2 (2026-12-08)

- Rebuilt with hardened shared `node-runtime` path-safety and home-expansion helpers (T891, #159).

## 1.2.1

- Slimmed build artifacts with shared esbuild/digest helpers and hardened canonical-JSON/digest consistency (T841, #150).

## 1.2.0 (unreleased)

- `evidence_capture` now atomically persists optional `executionReceipt` to `evidence-execution-receipt.json` (included as a hashed `role: "environment"` artifact), writes lightweight `evidence-checkpoint.json` alongside `evidence-manifest.json` and `evidence-capsule.json`, and returns `checkpointPath`, `executionReceiptPath`, and `capsuleSha256` (T834).
- All four read-only validation tools (`evidence_validate_analysis_plan`, `evidence_validate_manifest`, `evidence_validate_capsule`, `evidence_verify_replay`) now support reading trusted workspace file paths (`planPath`, `manifestPath`/`runDir`/`verifyDiskFiles`, `capsulePath`, `checkpointPath`/`replayDir`) with real on-disk byte SHA-256 verification and symlink/traversal protection while remaining strictly read-only and backwards-compatible with inline JSON inputs (T834).

## 1.0.1 (unreleased)

- Switched all tools to `namespace: { name: "domain.writing-review" }` and `exposure: "deferred"` (T768e / T774); plain Pi users enable `+tool_search` or pair with `drone-harness`.
- Added full extension entry `dist/extension.mjs` registering `evidence_capture` (with `realpath` traversal/symlink protection, pre-write manifest & capsule validation, atomic writes, and `pi-evidence:capture/v1` event bridge) while keeping `dist/index.readonly.mjs` strictly read-only (T769f / T780).

## 1.0.0 (unreleased)

Breaking: the package is now a pure Pi extension (T732).

- Removed the Drone plugin manifest, the Drone Desktop runtime (`dist/desktop-runtime.mjs`), the host
  loader (`./host` export, `dist/host.mjs`) and the Plugin API dependency.
- `pi.extensions` lists only `dist/index.readonly.mjs`; `dist/index.mjs` is now a library that
  registers no tools.
- Tools declare `annotations`, `namespace` and `exposure` instead of `drone: { readOnly, capabilities }`.
  Every tool is `direct`: plain Pi keeps `tool_search` off, so `deferred` tools would be unreachable.
- Tool `details` carry `v: 1`. `evidence_validate_manifest` returns
  `{ v, valid, errors, entries, totalBytes, verifications }` instead of the bare verification array.

## 0.3.1 (unreleased)

- `evidence_validate_manifest` reports a missing `entries` list as a readable error.
