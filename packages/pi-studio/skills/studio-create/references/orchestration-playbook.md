# 编排剧本（Orchestration Playbook）指南

## 1. 单轮工具链：优先 `codemode`
需要连续调用多个 MCP 或扩展工具并做过滤/汇总时，优先用 Pi 1.8.0 原生 `codemode` 在单轮内完成编排，避免把大段中间 JSON 反复搬进对话上下文。

## 2. 多阶段科研剧本（Playbook Skill 模板）
将可复用的多步工作流写成标准 Skill（`SKILL.md` <= 2 KB），声明式写清三要素：
1. **能力域展开**：列出需要激活的领域或工具（如 `capability_load({ domains })`）。
2. **专业 Bot 分工（`@gyoungwe/pi-bots`）**：
   - 并行只读调研/计算：`subagent({ bot: "literature", task: "..." })`、`subagent({ bot: "analysis", task: "..." })`；
   - 审稿硬闸门：关键结论或报告产出后，派给独立 `review` Bot 复核，未通过不得定稿；
   - 外部长任务等待：使用 `bot_wait` 挂起等待计算或定时唤醒，不写空轮询循环。
3. **产物与回读**：写明最终落盘路径与验证命令，交付前调用 `studio_verify` 核验。
