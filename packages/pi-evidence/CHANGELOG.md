# Changelog

## 1.0.0 (unreleased)

Breaking: the package is now a pure Pi extension (T732).

- Removed the Drone plugin manifest, the Drone Desktop runtime (`dist/desktop-runtime.mjs`), the host
  loader (`./host` export, `dist/host.mjs`) and the Plugin API dependency.
- `pi.extensions` lists only `dist/index.readonly.mjs`; `dist/index.mjs` is now a library that
  registers no tools.
- Tools declare `annotations`, `namespace` and `exposure` instead of `drone: { readOnly, capabilities }`.
  `evidence_validate_analysis_plan` and `evidence_validate_capsule` are `deferred`.
- Tool `details` carry `v: 1`. `evidence_validate_manifest` returns
  `{ v, valid, errors, entries, totalBytes, verifications }` instead of the bare verification array.

## 0.3.1 (unreleased)

- `evidence_validate_manifest` reports a missing `entries` list as a readable error.
