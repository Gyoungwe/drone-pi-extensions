---
name: studio-create
description: 搜索查重、导入或新建纯 Pi Skill、Pi Extension、MCP Server、Hook、多 Bot 编排剧本与现代原生 HTML 交互视图。Trigger when creating, importing, wrapping, or verifying a skill, tool, extension, MCP, hook, playbook, or interactive HTML UI.
metadata:
  domain: studio
---

# Studio Create — 四步纪律（先查后建，不过不交付）

## 1. 先查重与原生替代（强制第一步）
调用 `studio_check({ query, cwd, packagesToCheck })`：
- 扫描本机已装 Skill、MCP 与 Pi 包；
- 检索 Node 22 / ES2024 原生替代（禁止引入 `node-fetch`/`axios`/`glob`/`rimraf`/`uuid`/`chalk` 等冗余包）；
- 按返回的最小载体决策，严禁杀鸡用牛刀。

## 2. 能导入或编排就不新写代码
- 导入外部或本地 Skill / 把本地 `.py`/`.R`/`.sh` 包装为纯 Pi 工具：先用 `studio_import({ mode: "preview", ... })` 审查来源与 `sha256`，确认后再 `mode: "apply"`。
- 单轮多工具串联优先用 Pi 原生 `codemode`；多步多 Bot 协作直接写声明式 Playbook Skill。

## 3. 按需读取对应参考指南（每次只读所需文件）
- 写 Skill：`references/skill-guide.md`
- 写纯 Pi 1.8.0 扩展：`references/pi-extension-guide.md`
- 写 MCP 或 Hook：`references/mcp-and-hook-guide.md`
- 写编排剧本：`references/orchestration-playbook.md`
- 写现代交互 HTML UI：**先执行** `modern-web-guidance search` + `retrieve`，再读 `references/modern-web-ui-guide.md`

## 4. 交付前确定性门禁（必须 `ok: true`）
调用 `studio_verify({ targetKind, path, mcp })`：
- 任一检查项为 `fail` 时必须修复并重跑，直到 `ok: true` 才可向用户交付。
