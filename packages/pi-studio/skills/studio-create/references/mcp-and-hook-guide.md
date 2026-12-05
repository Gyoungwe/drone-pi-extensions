# MCP Server 与 Hook 创作指南

## 何时选 MCP vs 纯 Pi Extension
- **默认选纯 Pi Extension**：单脚本封装、轻量 HTTP API、需要 `ctx.ui` 或 `pi.events` 会话交互。
- **仅在以下情况选 MCP**：需要独立长驻 Python/R 运行时，或需要跨多个外部客户端共享同一工具服务。

## MCP 最小规范
1. Node 侧使用 `@modelcontextprotocol/sdk`，Python 侧使用标准 `mcp`（FastMCP）。
2. 通过 `stdio` 响应 JSON-RPC 2.0 `initialize` 与 `tools/list`，日志一律写 `stderr`，严禁污染 `stdout`。
3. 交付前运行 `studio_verify({ targetKind: "mcp", mcp: { command, args, cwd } })` 验证 3 秒内完成握手且无孤儿进程残留。

## Hook 两类场景
1. **Pi 会话内 Hook（默认推荐）**：在 Pi Extension 中用 `pi.on(...)` 挂载：
   - `tool_call`：参数与权限闸门；
   - `before_agent_start`：按需注入上下文（注意 `messageType === "custom"` 分支）；
   - `agent_before_settle`：交付前确定性自检。
   - 用 `studio_verify({ targetKind: "hook", path: "<ext.ts>" })` 校验事件名合法。
2. **仓库多代理双引擎 Hook**：同时维护 `.agents/hooks.json` 与 `.claude/settings.json`，保持事件集合对称；用 `studio_verify({ targetKind: "hook", path: "<repo-dir>" })` 校验 JSON 与对称性。
