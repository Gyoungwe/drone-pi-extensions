# Drone Pi Extensions

仓库：[Gyoungwe/drone-pi-extensions](https://github.com/Gyoungwe/drone-pi-extensions)（原 drone-plugins，旧地址自动跳转；本机目录名暂不改）。

## 仓库定位（2026-12-02 负责人定）

- **发布什么**：适用于所有 Pi 的 extension（扩展）。每个包是标准 Pi 包（`package.json` 的 `pi` 字段），装进普通 Pi（`pi install`）就能用，不依赖 Drone 宿主。
- **不发布什么**：界面（扩展不带 UI，界面由 Drone 宿主自带）、Drone 宿主、科研 harness、`@gyoungwe/plugin-api`。本仓没有“插件”这个概念，只有 Pi extension。
- **依赖关系**：本仓 → 只依赖 Pi 公开接口和声明的 Pi peer。Drone 主仓库（[Gyoungwe/Drone](https://github.com/Gyoungwe/Drone)）→ 把本仓发布的扩展随 App 内置，与宿主同进程运行；harness 通过 `pi.events` 话题、会话条目和工具结果消费扩展，不导入扩展源码。`plugin-api` 不再发版：其 Node 工具代码挪进本仓后停止维护。
- **约定**：配置键、数据目录、话题命名、只读入口和 harness 接法见 [纯 Pi extension 约定](docs/PI-EXTENSION-CONVENTIONS.md)。

> **过渡说明**：下文及 `docs/` 里的旧记录仍把这些包叫“插件”，并描述 `plugin.manifest.json`、托管后台、宿主能力调用、`plugin-api` 依赖和 Desktop UI 包。这些属于正在退役的托管模式（Drone 方案第 8 节逐单删除），以上方定位和约定为准。

## 当前状态

仓库已进入首个插件迁移阶段：`pi-knowledge` 作为独立的 `@gyoungwe` 包发布，运行时使用提交在本仓库内的自包含 bundle；宿主实现和私有源代码不作为外部依赖。

| 包 | 目的 | 状态（GitHub Release `<slug>-vX.Y.Z`，2026-11-30 核对） |
|---|---|---|
| `@gyoungwe/pi-core` | 任务授权与进度、`ask_user`、`todo`、两层长期记忆（纯 Pi extension，另有记忆库接口） | 已发布 0.3.0；1.0.0 候选：去掉托管模式与界面包，见包 CHANGELOG |
| `@gyoungwe/pi-research` | 研究证据、来源闭环与连接器 | 已发布 0.4.1；0.5.0 候选：只读子会话，子会话 PDF 走宿主 `document.pdfText` |
| `@gyoungwe/pi-knowledge` | 原生 Pi 知识 / Vault 与同包可选 UI | 已发布 0.5.0；0.5.1 候选：只读钩子声明为 read、无授权项目目录时按无项目检索、声明 `background-model-spend` |
| `@gyoungwe/pi-evidence` | 可移植证据合同与只读校验工具 | 已发布 0.3.0；0.3.1 候选：`evidence_validate_manifest` 缺 `entries` 时给可读错误 |
| `@gyoungwe/pi-analysis` | 原生 Pi 科学分析 adapter/readiness 门禁 | 已发布 0.3.0；0.3.1 候选：按 plugin-api 3.0.0 重新构建，无功能变化 |
| `@gyoungwe/pi-discovery` | 原生 Pi 发现入口、可选 Drone runtime 与面板 | 已发布 0.2.0；0.2.1 候选：按 plugin-api 3.0.0 重新构建，无功能变化 |
| `@gyoungwe/pi-inquiry` | 规范 Inquiry 账本、宿主事件运行时与可选 Desktop UI | 已发布 0.1.0（仅 GitHub Release，不发 npm）；0.1.1 候选：按 plugin-api 3.0.0 重新构建，无功能变化；正式 DMG GUI 验收仍为 `NOT_RUN` |
| `@gyoungwe/research-suite` | 聚合包 | 已发布 0.6.0；0.6.1 候选捆绑 `pi-core@1.0.0`、`pi-knowledge@0.5.1` 和 `pi-research@0.5.0` |

当前有 8 个工作区。升级到合并后的候选包前，卸载曾单独安装的 `@gyoungwe/desktop-ui-pack`、`@gyoungwe/pi-workbench` 和 `@gyoungwe/pi-connectors`，以免重复注册工具或界面贡献。

`@gyoungwe/pi-inquiry@0.1.0`：原 SQLite 领域代码保留 Git 历史，同包标准 Pi 入口、受管理 `inquiry.runtime@1` 与可选 UI 共用原格式 SQL/WASM owner，已接入 4 路宿主事件桥（`inquiry.compute`、`inquiry.decision`、`inquiry.local-execution`、`inquiry.task-terminal`）、两阶段 `inquiry.rerun` 宿主能力与 `workspace-write` promotion 权限，已取消 `private` 标志并就绪通过 GitHub Release 分发（不发 npm，不加入宿主默认锁定插件）；来源与迁移背景见 [Inquiry 候选记录](docs/inquiry-sqlite-migration-candidate.md)，正式 DMG GUI 验收仍为 `NOT_RUN`。

## 开发门槛

```sh
node scripts/prepare-plugin-api.mjs
npm ci
npm run check
```

准备脚本从 Drone GitHub Release 验证 Plugin API 的 SHA-256 和锁文件 SRI，并预填 npm 缓存。`npm run check` 构建各包，再检查构建产物、包级行为和干净安装。构建将已验证的 Plugin API 文件放入运行时包的 `bundleDependencies`，`research-suite` 还捆绑锁定的三个插件。`pi-research` 的 Plugin API peer 为宿主提供的可选类型依赖。

离线安装需要已验证的绝对路径 tarball 和已缓存的第三方依赖。使用 `DRONE_PLUGIN_API_TARBALL=/absolute/plugin-api.tgz node scripts/prepare-plugin-api.mjs --offline -- npm ci --offline --ignore-scripts --no-audit --no-fund`。随后可用相同的 `--offline -- npm run check` 包装命令传递已验证的 API。未发布的同版本开发包可使用 `--worktree --sha256 <hex> -- npm run check`，脚本会在临时副本重新锁定和安装依赖。

获授权的发布从 GitHub Actions 的 **Publish plugin release** 手动选择一个 workspace，填写与清单一致的 `expected_version`。工作流要求受保护的 `main` 和可公开的包，在干净安装并加载打包文件后创建 `<slug>-vX.Y.Z` 草稿，回读校验后发布 `.tgz` 与 `SHA256SUMS`。

Knowledge category precedence and the 0.2.1 / suite 0.1.10 source candidates are documented in [the category repair record](docs/knowledge-category-fix.md). The repair record preserves its historical scope; public release verification is recorded separately below.

2026-10-25 的 0.2.1 / 0.2.0 / 0.1.10 正式发布、公开包验收与完整性回读见 [发布记录](docs/knowledge-research-npm-2026-10-25.md)。三个版本均已公开，其他账户与平台边界保持未完成。

知识整页迁移、候选合同和原生 suite 收口状态见 [2026-10-25 候选验收](docs/knowledge-page-closure-2026-10-25.md)。

2026-10-26 原生 Pi 同包知识 UI 迁移子项、旧 UI 停用顺序与尚未完成的后端边界见 [迁移记录](docs/knowledge-ui-co-package-2026-10-26.md)。这不是新版本发布或整个 P2 完成声明。

P2 后台依赖、通用能力、单写者和旧数据接管方案见 [知识 runtime 迁移计划](docs/native-knowledge-runtime-plan.md)。其中基础修复、显式 owner 与完整原生组合已有真实 SDK 回归；Desktop 只读概览/搜索与两原生工具已通过同 owner、授权 broker、双受限进程和实际 SDK 派发；完整 Desktop 业务、旧桥与宿主后台退出仍未完成。

同 owner 的知识正文/双向链接/图谱/分类/jobs 阅读闭包与 CLI transport 抽取见 [阅读闭包候选](docs/native-knowledge-reading-2026-10-26.md)；这仍不代表完整 Desktop 迁移或正式发布。

审核策略的异步状态端口、独立授权设置写入和剩余 owner 边界见 [状态与设置候选](docs/native-knowledge-state-2026-10-26.md)。

候选审阅列表、精确只读预览、真实 coordinator 范围与剩余审核写入见 [审阅阅读候选](docs/native-knowledge-review-2026-10-26.md)。
