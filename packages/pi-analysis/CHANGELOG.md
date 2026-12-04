# Changelog

## 1.0.1 (unreleased)

- Switched all tools to `namespace: { name: "domain.single-cell-omics" }` and `exposure: "deferred"` (T768e / T774); plain Pi users enable `+tool_search` or pair with `drone-harness`.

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
