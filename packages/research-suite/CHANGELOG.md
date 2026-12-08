# Changelog

## 1.2.5 (2026-12-08)

- Bumped bundled `@gyoungwe/pi-core` to `1.2.2`, `@gyoungwe/pi-knowledge` to `1.2.3`, and `@gyoungwe/pi-research` to `1.1.5` for Drone v0.39.1 (T891, #158, #159).

## 1.2.4 (2026-12-08)

- Bumped bundled `@gyoungwe/pi-research` to `1.1.4` (visual PDF page reader, layout slicing, and local model breaker quota adaptation; T887 / #156).

## 1.2.3

- Bumped bundled `@gyoungwe/pi-knowledge` to `1.2.2` (shared in-process writer-lease coordinator, T881a-ext / #154).

## 1.2.2

- Bumped bundled `@gyoungwe/pi-research` to `1.1.3` (`pdfjs-dist@6.5.438`, Wave U1 / #249).

## 1.2.1

- Bumped bundled `@gyoungwe/pi-core` to `1.2.1`, `@gyoungwe/pi-knowledge` to `1.2.1` (C-2 + #216 Mode B), and `@gyoungwe/pi-research` to `1.1.2` (T865).

## 1.0.2 (unreleased)

- Bumped bundled `@gyoungwe/pi-core` to `1.1.2`, `@gyoungwe/pi-knowledge` to `1.0.3`, and `@gyoungwe/pi-research` to `1.1.0` (Phase 2 literature search, OA JATS fulltext reader, and `citation_verify`; T811).

## 1.0.1 (unreleased)

- Bumped bundled `@gyoungwe/pi-knowledge` and `@gyoungwe/pi-research` to `1.0.1` (`domain.<id>` namespaces and `exposure: "deferred"`; T768e / T774); `@gyoungwe/pi-core` remains `1.0.2` (`direct`).

## 1.0.0 (unreleased)

Breaking: the suite is a plain Pi package (T736).

- Removed `plugin.manifest.json`; the build no longer reads any manifest (its own or pi-knowledge's).
- `pi.extensions` lists every entry of each bundled package, including read-only entries; the build
  derives the expected list from the bundled packages' `pi.extensions`.
- Bundles `pi-research@1.0.0` (pure Pi extension with full and read-only entries), `pi-core@1.0.2`
  and `pi-knowledge@1.0.0`.
