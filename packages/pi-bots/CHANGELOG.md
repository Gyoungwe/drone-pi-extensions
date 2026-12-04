# Changelog

## 0.1.0

- Initial release of `@gyoungwe/pi-bots` as a pure Pi extension package.
- Bot definition parsing (`agents/*.md`), layered discovery with bundled ID protection, and first-use confirmation.
- Guarded `subagent` dispatch (`single`, `parallel`, `chain`, `continue`) with depth, cycle, rework, concurrency, and token budget limits.
- Child session tools (`contact_supervisor`, `handoff_report`), main session `handoff_candidates`, `bot_roster`, and `/bot` commands (`list`, `use`, `ask`, `run`).
- `pi-core:memory.context` branded identity responder and Pi-free `@gyoungwe/pi-bots/store` read-only subpath export.
- Research items ledger (`items.json`) with optimistic locking (`VersionConflictError`), `item_open`/`item_update`/`item_note`/`item_close`/`item_list`/`item_show` tools, `/items` & `/item answer` commands, and headless `contact_supervisor` fallback.
- One-shot waits (`waits.json`) with `bot_wait` tool, internal event matching (`compute.job_finished`, `handoff.completed`, `zotero.item_added`, `knowledge.changed`), and automatic `handoff.completed` emission.
- Read-only `bot_propose` draft tool and user-confirmed `/bot create` command with protected bundled ID enforcement.
- Structured `handoff_report.steps` and `expectedSteps` validation and `stepsSummary` completeness reporting.
