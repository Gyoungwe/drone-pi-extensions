# Skill 创作指南（渐进式披露）

## 适用场景
流程规范、领域检查清单、多工具协作剧本，或无需常驻进程/新原语的能力扩展。

## 硬性规范
1. **YAML Frontmatter**：必须包含非空 `name`（小写 slug，如 `rna-qc-playbook`）和清晰中英触发 `description`，建议补齐 `metadata.domain` 便于路由命中。
2. **正文严格 `<= 2048` 字节（推荐 `<= 1800` 字节）**：`SKILL.md` 只写触发条件、核心步骤与按需读取索引。
3. **细节下沉**：
   - 长模板、参数表、示例拆到 `references/*.md`；
   - 可执行脚本拆到 `scripts/*`，通过命令行调用而不粘贴进正文。
4. **相对路径安全**：正文引用的 `references/...`、`scripts/...` 必须真实存在于同技能目录内，禁止 `..` 越界。

## 验收
运行 `studio_verify({ targetKind: "skill", path: "<skill-dir>" })` 并确保 `ok: true`。
