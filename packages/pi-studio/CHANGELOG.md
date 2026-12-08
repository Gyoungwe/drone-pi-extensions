# Changelog

## 0.2.2 (2026-12-08)

- Added strict `pi-evidence` capsule checkpoint/blob SHA-256 and attestation verification in `capsule-verify`, unified skill directory discovery, and deduped symlinked skill directories via `realpath` (T887, #156).

## 0.2.1

- Slimmed build artifacts with shared esbuild/JSON Schema helpers and unified URL SSRF/frontmatter/symlink hardening via node-runtime (T841, #150).

## 0.1.0

- Initial pure Pi extension release of `@gyoungwe/pi-studio`.
- Added `studio_check`, `studio_import`, and `studio_verify` deferred tools across `dist/index.mjs` and `dist/index.readonly.mjs`.
- Added progressive-disclosure `skills/studio-create/` skill and five reference guides.
