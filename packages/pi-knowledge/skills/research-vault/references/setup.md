# Vault setup

pi-knowledge never guesses or creates a Vault. Until `pi-knowledge.dir` is set,
`knowledge_status` returns `unconfigured` with a hint and `/pi-knowledge-init` shows the same
hint; once set, `/pi-knowledge-init` shows the bound Vault.

## Settings

Set keys under `pi-knowledge` in `~/.pi/agent/settings.json` or the project's
`.pi/settings.json` (environment overrides in the package README). Editing settings is the
user's decision: show the exact change and let the user apply it, or apply it only after an
explicit yes.

| Key | Values | Meaning |
|---|---|---|
| `dir` | path | The Vault root (an Obsidian folder of Markdown notes) |
| `reviewMode` | `automatic` (default), `strict` | Whether answers and Wiki updates are held for checks/review |
| `profile` | `project`, `literature`, `hybrid` (default) | Vault layout |
| `depositMode` | `run-only`, `verified` (default), `rich` | How much the agent may persist |
| `subagentPolicy` | `none`, `read-local` (default) | What delegated specialists may read |
| `researchRoot` | path | Where run outputs and explainers live |

Profiles:

- `project`: project-centric questions, evidence, claims, runs and artifacts, with a small
  shared library.
- `literature`: cross-project papers, methods, concepts, entities and software, with a
  lighter project layer.
- `hybrid`: project evidence chain plus a reusable shared `Library/` and Wiki.

Deposition modes:

- `run-only`: only completed run summaries are kept.
- `verified`: run summaries, verified sources, evidence, supported claims, decisions, Wiki.
- `rich`: `verified` plus reusable concepts and entities.

## Helping a user choose

1. Ask what the Vault is for across projects (one Vault serves every project; the current
   project is only a partition under `Projects/<project>/`).
2. Inspect an existing folder read-only: its top-level layout and a few representative
   notes. Do not scan the whole disk, read credentials, follow symlinks or run project
   scripts.
3. Recommend a profile and deposition mode, show the settings change, and wait for the
   user. Existing notes are never migrated or remapped.
4. After the change, call `knowledge_status`, then `knowledge_status` (`action="prepare"`), and report
   the bound path. `knowledge_status` (`action="health"`) lists notes the index cannot read.
