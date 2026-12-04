# Changelog

## 0.1.0

- Initial release of `@gyoungwe/pi-bots` as a pure Pi extension package.
- Bot definition parsing (`agents/*.md`), layered discovery with bundled ID protection, and first-use confirmation.
- Guarded `subagent` dispatch (`single`, `parallel`, `chain`, `continue`) with depth, cycle, rework, concurrency, and token budget limits.
- Child session tools (`contact_supervisor`, `handoff_report`), main session `handoff_candidates`, `bot_roster`, and `/bot` commands (`list`, `use`, `ask`, `run`).
- `pi-core:memory.context` branded identity responder and Pi-free `@gyoungwe/pi-bots/store` read-only subpath export.
