# Changelog

## 0.1.1

- Added `pi-lab-tools:ssh-activity/v1` event and atomic `ssh-hosts-state.json` writeback (with credential redaction and prototype/bounds hardening), `ssh_probe` tool, and read-only `ssh_hosts` enrichment (T790c).

## 0.1.0

- Initial pure Pi extension package `@gyoungwe/pi-lab-tools`.
- Read-only entry (`dist/index.readonly.mjs`): `ssh_hosts`, `bio_db`, `show_image`, `compute_route`.
- Full entry (`dist/index.mjs`): `ssh` (fail-closed `pi-lab-tools:remote-policy/v1` / `ctx.ui.confirm`), `bio_environment`, `bio_env_registry` (with `conda`, `mamba`, `micromamba`, `uv`, `venv`, `system`), and bio session hooks (`/run-on`, platform guidance, >4 MiB bio file read guard).
- Pure Node library entry (`dist/lib.mjs`): topics, types, and `readSshConfigAliases` parser.
