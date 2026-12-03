# Changelog

## 1.0.0 (unreleased)

Breaking: the suite is a plain Pi package (T736).

- Removed `plugin.manifest.json`; the build no longer reads any manifest (its own or pi-knowledge's).
- `pi.extensions` lists every entry of each bundled package, including read-only entries; the build
  derives the expected list from the bundled packages' `pi.extensions`.
- Bundles `pi-research@1.0.0` (pure Pi extension with full and read-only entries). `pi-core@0.3.1`
  and `pi-knowledge@0.5.1` are unchanged.
