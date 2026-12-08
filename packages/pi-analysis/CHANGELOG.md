# Changelog

## 1.1.3 (2026-12-08)

- Hardened scientific `analysis_run` helpers and bulk RNA-seq plan validation, pruned dead code, and consolidated `node-runtime` helpers in analysis contract and reproducibility bundle (T891, #158, #159).

## 1.1.2 (2026-12-08)

- Made `analysis_run` tool parameters explicit JSON Schema with `spec.workflow` accepting `object | string` and optional field compatibility for local models (T887, #156).

## 1.1.1

- Slimmed build artifacts with shared esbuild/canonical-JSON helpers and hardened extension path/digest guards (T841, #150).

## 1.0.1 (unreleased)

- Switched all tools to `namespace: { name: "domain.single-cell-omics" }` and `exposure: "deferred"` (T768e / T774); plain Pi users enable `+tool_search` or pair with `drone-harness`.
- Added full extension entry `dist/extension.mjs` registering `analysis_run` (starting with `bulk-rnaseq@1.1.0`: readiness gate, project trust check, `discovery_execute_kernel` delegation, `differential-results.tsv` validation, and `evidence_capture` integration) while keeping `dist/index.readonly.mjs` strictly read-only (T769e / T780).

## 1.0.0 (unreleased)

Breaking: the package is now a pure Pi extension (T732).

- Removed the Drone plugin manifest, the host loader (`./host` export, `dist/host.mjs`,
  `analysisHostLoader`, `createAnalysisHost`) and the Plugin API dependency.
  Everything `./host` exported now comes from the package root (`"."`).
- The analysis contract types, `createAnalysisContext` and `analysisAdapterSnapshotSha256` are owned
  by this package; snapshot hashes are unchanged. `DroneHostPort` is no longer re-exported.
- `pi.extensions` lists only `dist/index.readonly.mjs`; `dist/index.mjs` is a library that registers
  no tools. `registerPiAnalysis` now lives in the read-only entry and returns nothing.
- Tools declare `annotations`, `namespace` and `exposure` instead of `drone: { readOnly, capabilities }`.
- Tool `details` carry `v: 1`.

## 0.3.1 (unreleased)

- Rebuilt against Plugin API 3.0.0; no functional changes.
