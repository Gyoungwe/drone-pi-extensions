# Changelog

## 1.0.2 (unpublished)

- The read-only entry registers `memory_save` (the same tool as the full entry), limited by the `pi-core:memory.context` identity: `access` decides each layer, `defaultLayer` applies, and with no identity it only reads (T758).

## 1.0.1

- `memory_save` (save, read, forget) works before a task plan is approved, like `todo`; other writes stay blocked until approval (T755).

## 1.0.0 (unpublished)

- `pi-core:memory.changed` and `pi-core:task.decision` go out as deep-frozen copies, like `pi-core:task.authorized` (T750).

pi-core becomes a pure Pi extension (T738). Breaking changes:

- Removed the Drone managed mode: `plugin.manifest.json`, `./host`, `./memory`, `./tools/*`,
  `dist/managed-runtime.mjs`, the Workbench host runtime and the Desktop UI package (`ui/`, task,
  Workbench and research panels, task message card). No dependency on `@gyoungwe/plugin-api`.
- Two entries: `dist/index.mjs` (task runtime, `todo`, `memory_save`, commands) and
  `dist/index.readonly.mjs` (`ask_user`, `workbench_status`, memory index). `"."` is now the
  library `dist/lib.mjs` (memory API for hosts); `registerPiCore` is gone.
- Removed tools: `set_status`, `deliver_files` (Drone's harness owns them), `workbench_plan`,
  `workbench_todo` (use `todo`) and `workbench_memory_save` (use `memory_save` with
  `target: "workbench"`). `ask_user` is rewritten on `ctx.ui` (about 260 instead of 1.5k tokens);
  its decision-proposal fields are gone.
- `memory_save` gains a global layer, `claim` (fact/judgment), authors from the branded
  `pi-core:memory.context` answer, a revision log with `undo`, and `pi-core:memory.changed`
  receipts. Memory moves to `.pi/pi-core/memory` and `<agentDir>/pi-core/memory`; 0.x memory is
  copied once and checked, the old directories stay.
- Task authorization is one `ctx.ui.confirm`; write authorization changes are announced on
  `pi-core:task.authorized`. Read-back checks use `pi-core:task.read-check`, decisions
  `pi-core:task.decision`, evictions `pi-core:host.context-evicted`, the Vault binding
  `pi-knowledge:read`. No more detection of Drone; no `DRONE_KNOWLEDGE_DIR`.
- Settings `pi-core.{replyLanguage,containerRuntime,taskWorkbench,globalMemoryDir}` with
  `PI_CORE_*` variables; `DRONE_REPLY_LANGUAGE`, `DRONE_CONTAINER_RUNTIME` and
  `DRONE_TASK_WORKBENCH` are read until 2.0.
- Commands `/pi-core-doctor` and `/pi-core-example` (report `schemaVersion` 2); `/drone-doctor`
  and `/drone-example` stay as warned aliases until 2.0.
- Message types `pi-core.task-status`, `pi-core.task-context`, `pi-core.task-continue`; tool
  `details` carry `v: 1`. A turn without any task no longer posts a task card.
- PDF deliverables are read with the bundled pdf.js worker (`dist/pdf-worker.mjs`).
