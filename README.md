# Drone Pi Extensions

仓库：[Gyoungwe/drone-pi-extensions](https://github.com/Gyoungwe/drone-pi-extensions)。

## 仓库定位

- **发布什么**：适用于任意原生 Pi 的纯 Pi extension（扩展）。每个公开包都是标准 Pi 包（通过 `package.json` 的 `pi` 字段声明入口、skills 或 prompts），直接装进普通 Pi 即可运行，不依赖 Drone 宿主，无宿主隔离，不含内置 UI。
- **不发布什么**：界面（由 Drone 宿主自带）、Drone 宿主、科研 harness，以及已退役停止维护的 `@gyoungwe/plugin-api`（其 Node 工具代码已迁入本仓内部包 `packages/node-runtime`）。
- **与 Drone 桌面端的关系**：[Gyoungwe/Drone](https://github.com/Gyoungwe/Drone) 桌面端随 App `extensions.lock.json` 锁定并内置选定的公开纯 Pi 扩展、同进程运行；同时，任意独立 Pi（推荐 `1.7.0+`）用户也可直接安装到 `~/.pi/agent` 使用。宿主与扩展仅通过工具结果 `details`、`pi.appendEntry`、`ctx.ui` 和版本化 `pi.events` 话题交互，不导入扩展源码。
- **扩展编写约定**：配置键、数据目录、话题命名、只读入口和降级规则见 [纯 Pi extension 约定](docs/PI-EXTENSION-CONVENTIONS.md)。

## 扩展包版本与定位

本仓共 12 个公开 Pi 扩展包（11 个独立扩展 + 1 个聚合包 `research-suite`），通过 GitHub Release 发布（标签格式 `<slug>-vX.Y.Z`，资产为 `gyoungwe-<pkg>-<version>.tgz` 与 `SHA256SUMS`；**本仓扩展未发布到公共 npm registry**）。其中聚合包 `research-suite-v1.2.5` 设为仓库 `Latest` Release：

| 包名 | 版本 | GitHub Release | 状态 | 入口（`pi.extensions`） | 定位 |
|---|---|---|---|---|---|
| [`@gyoungwe/research-suite`](packages/research-suite/README.md) | `1.2.5` | [`research-suite-v1.2.5`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/research-suite-v1.2.5) | 正式版（`Latest`） | 6 个入口（捆绑 `pi-core`、`pi-knowledge`、`pi-research` 全量 + 只读） | 聚合 Pi 包：捆绑 `pi-core@1.2.2`、`pi-knowledge@1.2.3`、`pi-research@1.1.5` 与对应 skills/prompts |
| [`@gyoungwe/pi-core`](packages/pi-core/README.md) | `1.3.0` | [`pi-core-v1.3.0`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-core-v1.3.0) | 正式版 | `./dist/index.mjs`、`./dist/index.readonly.mjs` | 任务授权与进度、结构化提问、`todo` 与两层长期记忆 |
| [`@gyoungwe/pi-bots`](packages/pi-bots/README.md) | `0.2.0` | [`pi-bots-v0.2.0`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-bots-v0.2.0) | 正式版 | `./dist/index.mjs`、`./dist/index.readonly.mjs` | Bot 定义、受控子代理派发、交接报告与 Bot 记忆身份 |
| [`@gyoungwe/pi-lab-tools`](packages/pi-lab-tools/README.md) | `0.3.3` | [`pi-lab-tools-v0.3.3`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-lab-tools-v0.3.3) | 正式版 | `./dist/index.mjs`、`./dist/index.readonly.mjs` | 远程 SSH 执行、生物数据库查询、生信环境管理、图像展示与 bulk RNA-seq 路线规划 |
| [`@gyoungwe/pi-knowledge`](packages/pi-knowledge/README.md) | `1.3.1` | [`pi-knowledge-v1.3.1`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-knowledge-v1.3.1) | 正式版 | `./dist/index.mjs`、`./dist/index.readonly.mjs` | 本地知识 Vault：检索、阅读、引用、主题记忆、Wiki 审阅与 WebDAV 同步（含 skills） |
| [`@gyoungwe/pi-research`](packages/pi-research/README.md) | `1.1.5` | [`pi-research-v1.1.5`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-research-v1.1.5) | 正式版 | `./dist/index.mjs`、`./dist/index.readonly.mjs` | 证据门控研究检索、阅读、研究运行与 Zotero 工具（含 skills） |
| [`@gyoungwe/pi-inquiry`](packages/pi-inquiry/README.md) | `1.1.4` | [`pi-inquiry-v1.1.4`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-inquiry-v1.1.4) | 正式版 | `./dist/index.mjs`、`./dist/index.readonly.mjs` | 工作区 Inquiry 账本（问题、尝试、产物、发现、决策、重跑） |
| [`@gyoungwe/pi-discovery`](packages/pi-discovery/README.md) | `1.1.2` | [`pi-discovery-v1.1.2`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-discovery-v1.1.2) | 正式版 | `./dist/index.mjs`、`./dist/index.readonly.mjs` | 探索日志、探索计划与沙箱 Python/R 逻辑内核 |
| [`@gyoungwe/pi-fastbrain`](packages/pi-fastbrain/README.md) | `0.1.0` | [`pi-fastbrain-v0.1.0`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-fastbrain-v0.1.0) | 可选安装 | `./dist/index.mjs`、`./dist/status.readonly.mjs` | 本地 Laya 分类与托管决策，默认关闭 |
| [`@gyoungwe/pi-analysis`](packages/pi-analysis/README.md) | `1.1.3` | [`pi-analysis-v1.1.3`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-analysis-v1.1.3) | 正式版 | `./dist/extension.mjs`、`./dist/index.readonly.mjs` | 科学分析 adapter 与 readiness 门禁：含完整执行入口 `./dist/extension.mjs`（`analysis_run`）与只读子入口 `./dist/index.readonly.mjs` |
| [`@gyoungwe/pi-evidence`](packages/pi-evidence/README.md) | `1.2.2` | [`pi-evidence-v1.2.2`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-evidence-v1.2.2) | 正式版 | `./dist/extension.mjs`、`./dist/index.readonly.mjs` | 证据清单、溯源、检查点与回放证明：含完整采集入口 `./dist/extension.mjs`（`evidence_capture`）与只读子入口 `./dist/index.readonly.mjs` |
| [`@gyoungwe/pi-studio`](packages/pi-studio/README.md) | `0.2.3` | [`pi-studio-v0.2.3`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-studio-v0.2.3) | 正式版 | `./dist/index.mjs`、`./dist/index.readonly.mjs` | 先查后造能力工坊、fail-closed 技能/脚本导入、技能蒸馏与确定性静态/运行校验（含 skills） |

另含 1 个内部私有工作区 `packages/node-runtime`（`@gyoungwe/node-runtime`，`private: true`），提供二进制状态、资源预留、路径安全、原子写入、规范摘要与容器执行辅助代码，构建时内联至各扩展产物，不单独发布。

## 快速开始

### 路径一：独立 Pi CLI 安装（推荐 Pi `1.7.0+`，Node `>=20`）

所有公开扩展包通过 GitHub Release 分发 `.tgz` 与 `SHA256SUMS`（未发布到公共 npm registry）。可先用 `gh release download` 或浏览器下载对应 Release 资产，再用 `pi install` 安装到 `~/.pi/agent`：

```sh
# 方式 A：安装聚合包，一次启用 pi-core + pi-knowledge + pi-research（含 skills 与 prompts）
gh release download research-suite-v1.2.5 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-research-suite-1.2.5.tgz'
pi install ./gyoungwe-research-suite-1.2.5.tgz

# 方式 B：按需单独安装单个扩展（以 pi-core 为例）
gh release download pi-core-v1.2.2 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-pi-core-1.2.2.tgz'
pi install ./gyoungwe-pi-core-1.2.2.tgz
```

> 提示：声明了 `exposure: "deferred"` 的领域扩展（`pi-knowledge`、`pi-research`、`pi-inquiry`、`pi-discovery`、`pi-analysis`、`pi-evidence`、`pi-lab-tools`、`pi-studio`）在独立 Pi 中需开启 `tool_search`（在设置中添加 `"defaultTools": ["+tool_search"]` 或运行 `pi --tools +tool_search`）；`pi-core` 与 `pi-bots` 的工具默认为 `direct`，无需开启 `tool_search`。

### 路径二：Drone 桌面端内置

[Drone](https://github.com/Gyoungwe/Drone) 已按主仓 `extensions.lock.json` 内置上述全部 11 个公开扩展包并自动管理领域激活与宿主桥接，使用 Drone 桌面端时无需手动执行 `pi install`。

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
  pi-analysis/        # 科学分析扩展（含完整执行入口与只读子入口）
  pi-evidence/        # 证据清单与采集扩展（含完整采集入口与只读子入口）
  pi-studio/          # 能力工坊与技能校验扩展（含 skills）
  research-suite/     # 聚合包（pi-core + pi-knowledge + pi-research + prompts）
  node-runtime/       # 内部私有 Node 运行时工具（不发布）
scripts/              # 纯扩展约束、结构/膨胀棘轮、Pi 包格式与安装冒烟脚本
docs/                 # 纯 Pi 扩展约定（PI-EXTENSION-CONVENTIONS.md）
.githooks/            # pre-commit 门禁钩子
.github/workflows/    # CI 与授权发布工作流
```

## 本地构建、测试与门禁

```sh
# 1. 安装依赖（并启用 .githooks/pre-commit）
npm ci

# 2. 全量构建 11 个公开扩展包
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
npm run smoke:pi-cli-extensions    # 真实 Pi CLI 安装与工具冒烟
npm run check:<package-dir>        # 单包构建与测试（如 npm run check:pi-core）
```

提交前钩子（`.githooks/pre-commit`）自动执行三项检查，也可手动运行：

```sh
node scripts/check-bloat.mjs --staged
node scripts/check-staged.mjs
node scripts/check-structure.mjs
```

## 授权发布

获授权的扩展发布通过 GitHub Actions 的 `.github/workflows/publish.yml` 手动触发：选择目标 workspace，填写与对应 `package.json` 一致的 `expected_version`。工作流在受保护的 `main` 分支上完成干净构建、打包与安装加载验证后创建 `<slug>-vX.Y.Z` GitHub Release，回读校验通过后发布 `.tgz` 与 `SHA256SUMS`。
