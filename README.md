# Drone Pi Extensions

仓库：[Gyoungwe/drone-pi-extensions](https://github.com/Gyoungwe/drone-pi-extensions)（原 `drone-plugins`，旧地址自动跳转）。

## 仓库定位

- **发布什么**：适用于任意原生 Pi 的纯 Pi extension（扩展）。每个公开包都是标准 Pi 包（通过 `package.json` 的 `pi` 字段声明入口、skills 或 prompts），直接装进普通 Pi 即可运行，不依赖 Drone 宿主，无宿主隔离，不含内置 UI。
- **不发布什么**：界面（由 Drone 宿主自带）、Drone 宿主、科研 harness、以及已停止维护的 `@gyoungwe/plugin-api`（其 Node 工具代码已迁入本仓内部包 `packages/node-runtime`）。
- **与 Drone 主仓的关系**：[Gyoungwe/Drone](https://github.com/Gyoungwe/Drone) 将本仓发布的扩展包随 App 内置并在同进程运行；宿主与扩展仅通过工具结果 `details`、`pi.appendEntry`、`ctx.ui` 和版本化 `pi.events` 话题交互，不导入扩展源码。
- **扩展编写约定**：配置键、数据目录、话题命名、只读入口和降级规则见 [纯 Pi extension 约定](docs/PI-EXTENSION-CONVENTIONS.md)（`docs/` 中其余早期文档为历史迁移记录，与当前约定冲突时以约定为准）。

## 扩展包版本与定位（2026-12-04 核对）

本仓共 10 个公开 Pi 扩展包，当前源码版本均已发布为 Drone `0.35.0` 预发布（GitHub Release `Pre-release`，标签格式 `<slug>-vX.Y.Z`），待 0.35.0 发版验收完成后统一转为正式版：

| 包名 | 源码版本 | 当前 GitHub Release | 发布状态 | 定位 |
|---|---|---|---|---|
| `@gyoungwe/pi-core` | `1.1.0` | `pi-core-v1.1.0` | `Pre-release`（0.35.0 预发布；上版正式 `v0.3.1`） | 任务授权与进度、结构化提问、`todo` 与两层长期记忆 |
| `@gyoungwe/pi-bots` | `0.1.0` | `pi-bots-v0.1.0` | `Pre-release`（0.35.0 预发布；首个版本） | Bot 定义、受控子代理派发、交接报告与 Bot 记忆身份 |
| `@gyoungwe/pi-lab-tools` | `0.1.0` | `pi-lab-tools-v0.1.0` | `Pre-release`（0.35.0 预发布；首个版本） | 远程 SSH 执行、生物数据库查询、生信环境管理、图像展示与 bulk RNA-seq 路线规划 |
| `@gyoungwe/pi-knowledge` | `1.0.1` | `pi-knowledge-v1.0.1` | `Pre-release`（0.35.0 预发布；上版正式 `v0.5.1`） | 本地知识 Vault：检索、阅读、引用、主题记忆、Wiki 审阅与 WebDAV 同步（含 skills） |
| `@gyoungwe/pi-research` | `1.0.1` | `pi-research-v1.0.1` | `Pre-release`（0.35.0 预发布；上版正式 `v0.5.0`） | 证据门控研究检索、阅读、研究运行与 Zotero 工具（含 skills） |
| `@gyoungwe/pi-inquiry` | `1.0.1` | `pi-inquiry-v1.0.1` | `Pre-release`（0.35.0 预发布；上版正式 `v0.1.1`） | 工作区 Inquiry 账本（问题、尝试、产物、发现、决策、重跑） |
| `@gyoungwe/pi-discovery` | `1.0.1` | `pi-discovery-v1.0.1` | `Pre-release`（0.35.0 预发布；上版正式 `v0.2.1`） | 探索日志、探索计划与沙箱 Python/R 逻辑内核 |
| `@gyoungwe/pi-analysis` | `1.0.1` | `pi-analysis-v1.0.1` | `Pre-release`（0.35.0 预发布；上版正式 `v0.3.1`） | 可移植科学分析 adapter 与 readiness 门禁（只读扩展） |
| `@gyoungwe/pi-evidence` | `1.0.1` | `pi-evidence-v1.0.1` | `Pre-release`（0.35.0 预发布；上版正式 `v0.3.1`） | 可移植证据清单、溯源、检查点与回放证明（只读扩展） |
| `@gyoungwe/research-suite` | `1.0.1` | `research-suite-v1.0.1` | `Pre-release`（0.35.0 预发布；上版正式 `v0.6.1`） | 聚合 Pi 包：捆绑 `pi-core@1.1.0`、`pi-knowledge@1.0.1`、`pi-research@1.0.1` 与对应 skills/prompts |

另含 1 个内部私有工作区 `packages/node-runtime`（`@gyoungwe/node-runtime`，`private: true`），提供二进制状态、资源预留与容器执行辅助代码，构建时内联至各扩展产物，不单独发布。

## 仓库结构

```text
packages/
  pi-core/            # 核心扩展（授权、提问、任务、记忆）
  pi-bots/            # Bot 与子代理扩展
  pi-lab-tools/       # 实验室与生信工具扩展
  pi-knowledge/       # 本地知识库扩展（含 skills）
  pi-research/        # 证据研究与 Zotero 扩展（含 skills）
  pi-inquiry/         # Inquiry 账本扩展
  pi-discovery/       # Discovery 与逻辑内核扩展
  pi-analysis/        # 科学分析只读扩展
  pi-evidence/        # 证据清单只读扩展
  research-suite/     # 聚合包（pi-core + pi-knowledge + pi-research + prompts）
  node-runtime/       # 内部私有 Node 运行时工具（不发布）
scripts/              # 纯扩展约束、结构/膨胀棘轮、Pi 包格式与安装冒烟脚本
docs/                 # 纯 Pi 扩展约定与历史迁移归档
.githooks/            # pre-commit 门禁钩子
.github/workflows/    # CI 与授权发布工作流
```

## 安装使用

每个公开扩展包均通过 GitHub Release 分发 `.tgz` 与 `SHA256SUMS`，可在原生 Pi（基线 `@earendil-works/pi-coding-agent@1.7.0`，Node `>=20`）中独立安装使用：

```sh
# 从 GitHub Release 下载对应包的 .tgz 后通过 Pi 安装
pi install /path/to/gyoungwe-pi-core-1.1.0.tgz

# 或安装聚合包一次启用 pi-core + pi-knowledge + pi-research
pi install /path/to/gyoungwe-research-suite-1.0.1.tgz
```

Drone 桌面端在主仓构建时按锁定清单内置上述扩展，用户无需手动安装。

## 本地构建、测试与门禁

```sh
# 1. 安装依赖（并启用 .githooks/pre-commit）
npm ci

# 2. 全量构建 10 个扩展包
npm run build

# 3. 完整检查门禁（版本饱和检查、构建、lint/结构棘轮、typecheck、纯扩展约束、
#    脚本测试、Pi 包格式检查、各包行为测试、pack 检查与干净安装冒烟）
npm run check
```

常用单项检查命令：

```sh
npm run lint                       # biome + lint 基线 + 结构棘轮（scripts/check-structure.mjs）
npm run typecheck                  # 全仓 TypeScript 类型检查
npm run check:pure-extension       # 纯 Pi extension 约束检查（scripts/pure-extension.mjs）
npm run check:pi-format            # Pi 包格式校验（scripts/check-pi-package-format.mjs）
npm run check:workspace-versions   # 工作区依赖版本一致性检查
npm run test:scripts               # 门禁与工具脚本单元测试
npm run smoke:install              # 打包产物干净安装与加载冒烟
npm run check:<package-dir>        # 单包构建与测试（如 npm run check:pi-core）
```

提交前钩子（`.githooks/pre-commit`）自动执行三项检查，也可手动运行：

```sh
node scripts/check-bloat.mjs --staged
node scripts/check-staged.mjs
node scripts/check-structure.mjs
```

## 授权发布

获授权的发布通过 GitHub Actions 的 **Publish plugin release**（`.github/workflows/publish.yml`）手动触发：选择目标 workspace，填写与对应 `package.json` 一致的 `expected_version`。工作流要求受保护的 `main` 分支和公开包，完成干净安装与加载验证后创建 `<slug>-vX.Y.Z` 草稿，回读校验通过后发布 `.tgz` 与 `SHA256SUMS`。勾选 `prerelease` 可发布为预发布（旧版 Drone 宿主不会选到）；发版转正时执行 `gh release edit <tag> --prerelease=false`。
