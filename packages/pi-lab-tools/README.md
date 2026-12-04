# @gyoungwe/pi-lab-tools

Pure Pi extension providing remote SSH execution, public biological database queries, bioinformatics environment inspection and registry management (`conda`, `mamba`, `micromamba`, `uv`, `venv`, `system`), chat image display, and declarative bulk RNA-seq compute route planning.

Works standalone in plain Pi without any Drone host dependency. Peer baseline: `@earendil-works/pi-coding-agent` `>=1.1.0 <2.0.0`.

## Entries

- `dist/index.readonly.mjs` (read-only, zero file-write or `child_process` APIs):
  - `ssh_hosts` (`domain.data-compute`, `deferred`, `readOnlyHint: true`)
  - `bio_db` (`domain.bio-databases`, `deferred`, `readOnlyHint: true`)
  - `show_image` (`domain.figures-presentation`, `direct`, `readOnlyHint: true`)
  - `compute_route` (`domain.data-compute`, `deferred`, `readOnlyHint: true`)
- `dist/index.mjs` (execution, write, and session hooks):
  - `ssh` (`domain.data-compute`, `deferred`, fail-closed remote approval)
  - `bio_environment` (`domain.data-compute`, `deferred`, `readOnlyHint: true`)
  - `bio_env_registry` (`domain.data-compute`, `deferred`, persists to `<agentDir>/pi-lab-tools/bio-envs.json`)
  - `/run-on` command (`auto`, `local`, or `<host>`), `before_agent_start` platform/placement hints, and `tool_call` guard blocking whole-file `read` on >4 MiB FASTQ/BAM/SAM/CRAM/VCF/FASTA/GTF files.
- `dist/lib.mjs` (pure Node library export, zero `@earendil-works/*` imports, no `default` export).

## Events (`pi.events`)

| Topic | Payload (`v: 1`) | Fallback when unclaimed |
|---|---|---|
| `pi-lab-tools:ssh-hosts/v1` | `{ v: 1, claim(), reply(hosts) }` | Reads `<agentDir>/drone/compute/hosts.json` and `~/.ssh/config` read-only. |
| `pi-lab-tools:remote-policy/v1` | `{ v: 1, tool, command, host, cwd?, sessionId?, claim(), reply(verdict) }` | Warns on dangerous command patterns and asks via `ctx.ui.confirm`; fails closed when `!ctx.hasUI` or declined. |

## Session Entries

- `drone-run-on-v1`: `{ v: 1, runOn: "auto" | "local" | { host: string } }` persisted via `pi.appendEntry`.

## Data Directory

- `<agentDir>/pi-lab-tools/bio-envs.json` (with read-only fallback to legacy `<agentDir>/drone/environments.json` and `<agentDir>/environments.json`).
