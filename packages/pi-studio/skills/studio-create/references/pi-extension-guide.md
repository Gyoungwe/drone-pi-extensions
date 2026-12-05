# 纯 Pi 1.8.0 Extension 创作指南

## 适用场景
封装单个本地脚本 / CLI / HTTP API、注册带 TypeBox 校验的工具，或在会话内用 `ctx.ui` 交互。

## 架构铁律
1. **零宿主私有耦合**：严禁导入 `@drone/*`、`@gyoungwe/plugin-api` 或 Electron；普通终端 `pi` 与桌面端 Drone 100% 通用。
2. **默认导出入口**：`export default function (pi: ExtensionAPI)`，单文件行数 `<= 400`（建议 `<= 350`）。
3. **工具声明**：
   - 默认 `exposure: "deferred"`，避免污染常驻上下文；
   - 使用 TypeBox 精确定义 `parameters`（`additionalProperties: false`）；
   - 准确声明 `annotations: { readOnlyHint, destructiveHint, openWorldHint }`；
   - `details` 必须是带 `v: 1` 的普通对象。
4. **Node 22 原生 API 优先**：用 `fetch`、`node:fs/promises`（`glob`/`rm`/`mkdir`）、`node:crypto`（`randomUUID`）、`node:util`（`parseArgs`/`styleText`）；执行外部命令一律 `execFile(..., { shell: false })`，严禁 `shell: true`。
5. **会话内交互**：先检查 `ctx.hasUI`，再调 `ctx.ui.confirm` / `select` / `input` / `setStatus`；无 UI 时 fail-closed 或降级。

## 验收
运行 `studio_verify({ targetKind: "pi-extension", path: "<file.ts>" })` 并确保 `ok: true`。
