# Changelog

## 0.5.7 (2026-12-29)

- Recorded explicit `executionMode` (`local`, `host_managed`, `direct_ssh`) across background task contracts, runner, store summaries, and `task_start` outputs (Item #690 Stage 1B, #227).
- Bundled tightened `node-runtime/scrub-secrets` `Basic`/`Bearer` rules synced from Drone (Item #656, #224).

## 0.5.6 (2026-12-27)

- Bundled synced `node-runtime/scrub-secrets` rules covering quoted `Bearer`/`Authorization` headers and replaced bare sleep with deterministic task-exit polling in `background-tasks-security.test.ts` (Item #656).

## 0.5.4 (2026-12-20)

- Treated a Linux process group whose remaining members are all zombies as dead in `isProcessGroupAlive`, so finished background tasks no longer report as running (#548).

## 0.5.3 (2026-12-15)

- Fixed Windows `agy.provider` environment filtering to preserve case-insensitive Windows system/proxy variables and set both `HOME` and `USERPROFILE` (without case-duplicate collisions) in isolated profile mode.
- Added case-insensitive `PATH` lookup and `%LOCALAPPDATA%\agy\bin\agy.exe` discovery in `executable()`, and enabled `windowsHide: true` on `win32` across all `agy` `spawn` call sites.

## 0.3.3 (2026-12-08)

- Hardened `show_image` security checks, consolidated `node-runtime` helpers across SSH/bio/image modules, and pre-split `bio/databases.ts` into `bio/databases-queries.ts` (T891, #158, #159).

## 0.3.2 (2026-12-08)

- Upgraded `show_image` to return multimodal image content blocks with post-realpath extension verification, cwd-escape / NUL-byte guards, and a 12 MiB aggregate context cap (T887, #156).

## 0.3.1

- Slimmed build artifacts with shared esbuild/JSON Schema helpers and hardened pinned-DNS streaming SSRF, symlink, and canonical JSON/digest guards (T841, #150).

## 0.2.0

- Upgraded read-only `bio_db` with evolutionary/comparative genomics and taxonomy sources (`datasets` NCBI Datasets v2 genomes, `taxonomy` NCBI Taxonomy v2, `gbif` GBIF Species v1, `bold` BOLD v5 Portal API) and GEO/SRA -> ENA `action: "samplesheet"` (`nf-core/rnaseq` v3.14+ `samplesheet.csv` preview).
- Added trusted-workspace `omics_fetch` tool (`manifest`, `fastq` with HTTP `Range` resume + streaming MD5 verification, and `genome` with GET-only NCBI Datasets v2 ZIP + `PK\x03\x04` magic + SHA-256 receipt) in `dist/index.mjs` and exported core helpers from `dist/lib.mjs`.

## 0.1.1

- Added `pi-lab-tools:ssh-activity/v1` event and atomic `ssh-hosts-state.json` writeback (with credential redaction and prototype/bounds hardening), `ssh_probe` tool, and read-only `ssh_hosts` enrichment (T790c).

## 0.1.0

- Initial pure Pi extension package `@gyoungwe/pi-lab-tools`.
- Read-only entry (`dist/index.readonly.mjs`): `ssh_hosts`, `bio_db`, `show_image`, `compute_route`.
- Full entry (`dist/index.mjs`): `ssh` (fail-closed `pi-lab-tools:remote-policy/v1` / `ctx.ui.confirm`), `bio_environment`, `bio_env_registry` (with `conda`, `mamba`, `micromamba`, `uv`, `venv`, `system`), and bio session hooks (`/run-on`, platform guidance, >4 MiB bio file read guard).
- Pure Node library entry (`dist/lib.mjs`): topics, types, and `readSshConfigAliases` parser.
