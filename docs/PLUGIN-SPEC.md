# Drone 插件规范 v1

> **已被取代（2026-12-02）**：本仓改为只发布纯 Pi extension，不依赖 Drone 宿主、不带界面。新约定见 [PI-EXTENSION-CONVENTIONS.md](PI-EXTENSION-CONVENTIONS.md)。本文描述的 manifest、托管后台、宿主能力和 UI 包随 Drone 方案第 8 节逐单退役，冲突时以新约定为准。

本文是 Drone 插件（能力插件、UI 插件、组合包）格式与内容的**唯一权威规范**。UI 组件层的细节（槽位 props、样式纪律、热重载）见宿主仓库 `packages/desktop/resources/ui-plugins/SPEC.md`，本文只在需要时引用它。

规范中的「必须」是硬性要求，由 `npm run check` 和验收拦截；「应当」是默认做法，偏离时要在 README 写明原因。平台能力的实现状态以 Drone `docs/pluginization/v3-evidence.md` 和对应门禁结果为准。

---

## 1. 目标与边界

1. **宿主不依赖可选插件。** Drone 在只安装「必需插件」（§6.1）的情况下，必须能启动、通过全部测试、完成核心流程（新任务、知识库、技能与连接、主机）。任何可选插件缺失、损坏或不兼容，只能让对应功能消失或降级，不能让宿主报错、白屏或拒绝启动。
2. **用原生 Pi 包扩展功能。** 新功能以标准 Pi 包（npm 包 + `package.json` 的 `pi` 字段）交付，安装后同时能在原生 Pi 和 Drone Desktop 中使用。Drone 专属能力（界面、能力协商、结果合同）是在 Pi 包之上的**可选增强**，不是另一套插件系统。
3. **宿主只负责机制，插件负责功能。** 宿主提供会话、授权、存储、界面框架和公开合同；领域逻辑（知识、分析、证据、连接器……）放在插件里。

---

## 2. 插件分级

| 级别 | 是什么 | 最低要求 | 在 Drone 中的表现 |
|---|---|---|---|
| **L0 原生 Pi 包** | 任何带 `pi` 字段的 npm 包（第三方也可以） | 符合 Pi 包规范 | 工具、技能、提示词正常可用；在「技能与连接」中显示为通用包；没有专属界面 |
| **L1 Drone 能力插件** | L0 + `plugin.manifest.json` | §4、§5 | 增加能力协商、权限声明展示、结果合同、版本兼容检查 |
| **L2 Drone UI 插件** | 带 `ui/plugin.json`（`droneUi: 1`）的包 | §4、§7 | 挂载到宿主槽位或区域，或作为无头插件运行 |
| **组合包** | 同时满足 L1 和 L2 | 同上 | 能力与界面一起安装、一起启停 |

一个包只发布到一个 npm 名下；能力和界面属于同一功能时，**应当**做成组合包，而不是拆成两个互相依赖的包。

---

## 3. 目录与 `package.json`

```text
packages/<name>/
  package.json             # 必须
  plugin.manifest.json     # L1/L2 必须
  README.md                # 必须：用途、工具清单、权限说明、降级行为
  src/                     # 源码（必须是构建输入，不能只有占位）
  dist/                    # 构建产物，由 src 生成并提交（发布产物必须能从 src 复现）
  skills/<skill>/SKILL.md  # 可选：随包分发的 Pi 技能
  prompts/*.md             # 可选
  ui/plugin.json           # L2：UI 插件清单
  ui/src/                  # L2：UI 入口
  test/                    # 必须：至少一条注册测试 + 一条降级测试
  scripts/build.mjs        # 必须：支持 --check（校验 dist 与 src 一致）
  scripts/smoke.mjs        # 必须：从 npm pack 产物安装后加载
  build-manifest.json      # 必须：artifactSource、输入哈希、输出哈希
```

`package.json` 要求：

| 字段 | 规则 |
|---|---|
| `name` | 第一方用 `@gyoungwe/<name>`；能力插件以 `pi-` 开头 |
| `version` | semver；已发布版本永不覆盖 |
| `type` | `"module"` |
| `pi.extensions` / `pi.skills` / `pi.prompts` | 指向包内相对路径；只能指向本包文件（聚合包 §6.3 除外） |
| `peerDependencies` | Pi 运行时 `@earendil-works/pi-coding-agent: ">=1.1.0 <2.0.0"` 只能作为 peer，**禁止**打包 Pi runtime；纯 UI 包把 `@gyoungwe/plugin-api` 也作为 peer（由宿主提供） |
| `dependencies` | 使用 Plugin API 运行时的插件固定到根工作区相同的 GitHub Release tarball，通过 `bundleDependencies` 随包提供已验证的 API；可以依赖普通 npm 库。**禁止**依赖其他 Drone 插件（§6.2） |
| `files` | 显式白名单：`dist`、`lib`、`skills`、`prompts`、`ui`、`plugin.manifest.json`、`build-manifest.json`、`README.md`、`package.json` |
| `keywords` | 包含 `pi-package`，便于 Pi 和用户发现 |
| `scripts` | 必须有 `build`、`build:check`、`test`、`smoke`、`typecheck`，以及串起它们的 `check` |

---

候选 1.3 的 `roots.describe(null)` 只描述本 activation 已批准根；`state.reserve({root,path})` 只为已批准且已存在的 JSON 状态目录保留独占写者，不需要派生 resource 子进程，也不授权 Vault 正文或任意文件。宿主与标准原生适配共用 `@gyoungwe/plugin-api/node/reservations` 的本机同用户 `state-writers` 协议，协调目录属于 application-state；只有域、在途工作和资源成功关闭后才释放，失败保留并要求显式恢复。API 根/UI/runtime 合同不引入 Node；独立 Node 子路径不改变插件权限。此能力仍是未发布候选，不能把源码/fixture 检查写成正式安装包支持。

## 4. `plugin.manifest.json`

```json
{
  "schemaVersion": 1,
  "id": "drone-pi-example",
  "version": "0.1.0",
  "pi": { "apiVersion": 1, "minHostVersion": "1.1.0", "testedHosts": ["1.1.0", "latest"] },
  "drone": { "pluginApi": 1, "resultContract": "drone-result/v3" },
  "entrypoints": {
    "extension": "./dist/index.mjs",
    "host": "./dist/host.mjs",
    "worker": "./lib/runtime/worker.mjs",
    "skills": "./skills",
    "ui": "./ui/plugin.json"
  },
  "capabilities": ["analysis"],
  "tools": ["example_status", "example_run"],
  "hosts": ["native-pi", "drone-desktop"],
  "requires": { "hostCapabilities": ["vault-read"] },
  "permissions": {
    "filesystem": ["workspace-read"],
    "network": [],
    "subprocess": [],
    "externalWrites": false
  }
}
```

| 字段 | 规则 |
|---|---|
| `schemaVersion` | 必须为 `1` |
| `id` | 必须匹配 `^drone-[a-z0-9-]+$`，全局唯一，发布后不再更改 |
| `version` | 必须与 `package.json` 的 `version` 一致 |
| `pi.apiVersion`、`pi.minHostVersion` | 必填；`testedHosts` 列出 CI 实际跑过的 Pi 版本 |
| `drone.pluginApi` | 必须为 `1` |
| `drone.resultContract` | 必须为 `drone-result/v3` |
| `drone.provides` | API 1.3 候选：`{service:{version:正整数,operations:非空唯一操作名数组}}`；须有 `desktopRuntime` |
| `drone.requires` | API 1.3 候选：`{alias:{service:服务合同名,version:正整数}}`；不接受包名或 npm 依赖，须有 `desktopRuntime` |
| `drone.recordAdoptions` | 临时 API 1.3 候选：`{logicalType:{legacyType,fromVersions:[精确稳定版本],removeBeforeVersion:删除版本}}`；须有 `desktopRuntime`，到删除版本清单即不合格 |
| `drone.nativeChildSessions` | 只接受 `"read-only"`，须有 `desktopRuntime`。声明后宿主才把本包 native 入口加载进子代理子会话，并以 `{kind:"child",readOnly:true,files:"none"\|"read"}` 调用 `createNativeSession`；`files` 只是宿主事实，不授根或权限，插件须据此只注册只读能力。未声明的包不进入子会话 |
| `drone.networkReads` | 可选：`["主机[:端口]/路径"]`，列出只读的 POST 接口（例如 Zotero connector 的 `ping`）。主机必须已在 `permissions.network` 声明，须有 `desktopRuntime`。受管运行时里 POST 默认是写入、每次由宿主询问；列在这里的才能走 `network.read`。不列等于更严格，不会出错。受管运行时没有直接联网能力，`permissions.network` 的主机按 `主机[:端口]` 精确匹配，本机服务必须写端口 |
| `drone.credentials` | 可选：`[{ slot, label: { zh, en }, hosts, header, fields, authentication? }]`，声明宿主保管的密钥槽位（须有 `desktopRuntime`）。用户在 Drone 设置「UI 插件 → 插件凭据」填写；`network.*` 请求写 `credential: "<slot>"` 且目标主机在 `hosts`（`permissions.network` 的子集）内时，未声明 `authentication` 的槽位沿用宿主直接附加 `header` 的行为，插件代码不能自设这个头，也读不到密钥。`fields` 是非机密参数（如库 ID），经 `credentials.status` 可读。新增可选字段 `authentication` 只接受 `"http-basic-digest"`，此时 `header` 必须严格为 `Authorization`，`fields` 必须为 `[]`；插件请求传非机密参数 `httpAuth: { username }`，由宿主用槽位密码响应 Basic/Digest 质询，密码绝不交给插件代码。插件须先检查 `credentials.status` 返回的槽位认证元数据，不支持时报告不可用；不支持该合同的旧宿主会在任何网络 IO 前拒绝请求。槽位定义变了旧密钥失效；只改版本号保留 |
| `drone.consumes` | API 1.3 候选：`{role:{servicePrefix:服务名前缀,version:正整数}}`；按前缀枚举所有已安装提供方（例如 `task.acceptance:` 验收器），须有 `desktopRuntime` |
| `drone.taskGrants` | 只接受 `"request"`，须有 `desktopRuntime`。声明后插件可经 `task.grant.request` 请宿主为当前任务签发一次授权；授权只由宿主弹窗创建，插件返回值或 JSON 记录不能伪造 |
| `drone.workspaceRead` | 只接受 `"session"`，须有 `desktopRuntime`。声明后宿主按当前会话的读权限提供工作区读取；此时 `permissions.filesystem` 里的 `workspace-read`/`workspace` 由会话满足，不再在启用时单独选择目录 |
| `entrypoints` | 至少一项；每个路径必须存在，并且包含在 `files` 里。`host` 只供宿主组合根使用（§6.1） |
| `capabilities` | 来自固定词表（§4.1）；不在词表内的值视为错误 |
| `tools` | L1 必填：本包注册的全部工具名；必须与运行时实际注册的完全一致（smoke 校验） |
| `hosts` | `native-pi`、`drone-desktop` 的非空子集；只写 `drone-desktop` 时必须在 README 说明原因 |
| `requires.hostCapabilities` | 依赖的宿主能力，由 `negotiateCapabilities` 协商；缺失时插件必须返回 `degraded` 或 `incompatible`，不能抛错 |
| `permissions` | **如实**声明：`filesystem`（`workspace-read`、`workspace`、`workspace-write`、`configured-vault`、`configured-vault-write`、`vault-read`、`application-state`、`application-state-write`、`binary-state-read`、`binary-state-write`）、可选 `model`（仅接受 `background-model-spend` 的无重复数组；缺省表示禁止后台模型花费）、`network`（主机名列表或已配置服务边界 `configured-services`）、`subprocess`（可执行名列表）、`externalWrites`（布尔）。实际行为超出声明即判不合格 |

**官方 Pi 格式合规（2026-10-29）。** 每个声明 `pi` 的包都必须能被官方 Pi 的包管理器当作来源解析并加载（等同 `pi -e <包目录>`）：扩展无加载错误、声明的技能可发现，并在按包自身方式配置后注册其 `plugin.manifest.json` 声明的全部工具（如 pi-knowledge 需先有知识目录，未配置时只提供 `/drone-init` 与状态/检索工具）。`npm run check:pi-format` 自动检查 `packages/` 下全部这类包，已纳入 `npm run check`。这只证明格式与可加载性，不要求在原生 Pi 中完成领域闭环。

`application-state` 只声明宿主明确指定的插件状态目录及已登记的本机资源协调目录，不能推导出整个 HOME 的权限。0.3 knowledge 候选把既有配置/SQLite 状态和 `~/.drone/runtime-leases/knowledge-writers` 的本机同用户租约列入此范围；host/broker 必须另行验证具体 root 与操作。新增词表不代表旧宿主已经支持或自动授予该能力，尚未接通时只能保留候选/未验收状态。

候选受管 Desktop 的 `application-state` 只允许读取用户明确选择的状态根；`application-state-write` 是另一个显式声明，要求启用时展示状态 JSON 读写并取得独立写 grant。旧只读授权不能自动升级。状态写入仅经 `state.writeJson`：限定 `.json` 文件、版本比较、原子写和写后回读，仍受逐调用 write 效果授权约束，bootstrap 禁止写入。该声明不授权 Vault 正文、任意文件或外部服务写入；状态根之外的副作用仍必须单独声明并获批。候选实现与真实安装包验收未完成前不能记为发布支持。

候选 API 1.3 的受管运行时使用 `entrypoints.desktopRuntime`；`entrypoints.resources` 为 `{resourceId: relativeEntry}` 映射，ID 非空、每个入口必须是包内实际文件且随 npm 包发布，声明资源时必须声明其 Desktop owner。资源在独立进程中运行，SQLite 等写目录由宿主选定；manifest 不赋予 Vault 或任意路径权限。

同包 UI 的 `droneUi: 2` 需要宿主已验证 installed desktopRuntime 来源；v1-only 宿主应在加载前拒绝。原生 `PluginNativeSession.toolEffects` 明确声明每个工具的 read/write 效果，未声明时宿主按写操作处理，不能依赖插件自定义 metadata 推断。可信 scope 的 `workspaceId` 是身份标识，`workspaceDirectory` 才是实际目录；两者都来自宿主，目录值本身不赋予文件访问权。API 1.3 尚未发布时只允许记录指纹的私有验收，正式最低依赖及公开 clean install 仍是发布门禁。

manifest 是声明，不是安全边界：外部写入、远程执行、删除和发布仍由宿主授权。宿主会在安装确认和插件详情中展示 `permissions` 与 `tools`。

权限声明不授予授权；宿主按 `subprocess-install`、`background-model-spend` 类别分别向用户请求批准，类别名称当前不是 manifest 字段。

临时旧会话记录导入只能通过两项 write 能力 `session.records.adoption.inspect({type})` / `commit({type,legacyId,legacyHash,data})`。inspect 只在真实用户批准后返回已声明精确旧 tag 的当前 branch 最新候选，并明确 creator/packageVersion=unknown；fromVersions 只是当前迁移器支持范围，不能证明旧记录来自哪个包或版本。不能导入 `plugin-record:` / `plugin-notice:` 的其他来源 namespace。普通 records.read 没有 legacyTypes 参数。

### 实际会话工具与事件链（1.3 候选）

`session.tools(null)` 是 read，逐次读取实际 SDK 的工具配置，只返回 `[{name,readOnlyHint:boolean|null}]`；缺少 hint 时为 null，工具名称不产生权限。无当前真实会话时拒绝；这个异步能力不模拟同步 `pi.getAllTools()`，也不要求模型网络声明。

`session.records.read(null)` 的 mode 只来自真实 SDK：persistent 与 memory 分开，lazy persistent 仍可能 deferred，memory 是明确未落盘的 live-only。checkpoint 恢复不得从 executionConsent/roots/proof 等 JSON 取得当前 owner/source/session 授权；storage 展示扩展应由插件自己的 view/decoder 实现，不能向宿主添加领域状态字段或用 UI 状态授予权限。

managed native 新增 input、tool_call、turn_start、turn_end，复用 eventEffects（除 session_start 外默认 write）与真实 caller/权限/取消。input 的 transform/handled 和工具参数就地变更由实际 SDK 按注册顺序传递。turn_end 暂只支持 null、空对象、continue 布尔结果；返回 entries 或就地修改 event.entries 均明确拒绝，不能绕过 source-owned session.records 追加其他来源检查点。完整 owned boundary draft broker、任务一次授权和自动续作仍须单独实现，不得用 continue 布尔或恢复的 JSON proof 代替授权。宿主对应真实 SDK 与受限进程证据见 Drone `docs/pluginization/native-plugin-chain-events-evidence.md`。

managed native 还可订阅 `agent_settled`：SDK 结束整次运行（含续作与重试）并清除流式状态后触发，返回值忽略。宿主在运行期间拒绝 `session.notify`（排队的会话消息会延长运行），所以受管插件的运行状态卡在运行中只暂存，到 `agent_settled` 再发；不能把拒绝当作存储失败。

managed native 还可订阅宿主事件 `drone:context-evicted`（eventEffects 照常声明）：宿主只投递当前会话的淘汰事件，按已知字段重建为 `{sessionId, toolCallIds}`（最多 64 个字符串），上下文为该会话的实际 SDK ctx；其他进程内宿主事件（如 `drone:task-write-consent`）没有受管形式。`session.capabilities(null)` 是 read，返回实际分支上最新宿主能力检查点的能力 ID（最多 16 个，无检查点为空数组），不授予任何工具。`session.decision.record({id,kind,summary,basis})` 是 `approval: own` 的 write，`kind` 限 `task-authorization`/`rebind`/`zotero-write`；宿主把编号前缀为插件 ID，并填写调用会话的项目与当前时间后写入用户可撤销的决策日志，记录本身不产生任何授权。

commit 必须再次批准并重验 branch/id/hash、尚无该 own-source checkpoint，保存新 namespace 并真实持久化回读；原记录保留。hash 仅用于并发核对，不是授权/provenance token；已有 own-source checkpoint 后 inspect 不再暴露旧值。deferred/needs-reopen 不能称导入完成。迁移器必须按具体旧数据格式与真实 scope 验证，导入的 approved、roots、proof 等 JSON 不能变成 live 文件/模型/执行许可或科学验收 proof，必须重新获取当前真实授权与 opaque 执行回执。Core 目标支持 0.1.9/0.2.0 的旧全局检查点并在 0.3.0 前移除此临时声明，Knowledge 支持 0.2.0/0.2.1 并在 0.4.0 前移除；具体生产迁移器仍须单独验收，不能用通用端口 fixture 代替。

宿主加载能力插件时，应把 manifest 的 `permissions` 传给
`createPermissionedHostPort`（来自 `@gyoungwe/plugin-api`）。该适配器在调用
宿主授权端口前拒绝未声明的文件、网络、子进程和外部写入操作，并产生不含凭据和正文的
`PluginPermissionAuditEvent`。插件直接调用 Node 文件、网络或子进程 API 不会因此获得进程级
隔离；需要真正沙箱时必须由宿主提供独立进程能力并单独验收。

### 4.1 能力词表

取自现有第一方插件已经在用的值：`knowledge`、`research`、`search`、`evidence-context`、`analysis`、`planning`、`tasks`、`files`、`evidence`、`provenance`、`replay`、`connectors`、`discovery`、`read-only`、`provenance-receipts`、`ui`、`core`。`core` 表示提供通用宿主工具工厂的基础包；新增词条需要同时修改本表和 `scripts/check-manifests.mjs`；检查器会校验能力词表。

---

## 5. 能力插件（L1）内容要求

1. **只依赖公开合同。** 只能 import `@gyoungwe/plugin-api`、Node 内置模块和普通 npm 库。禁止 import `@drone/*`、`electron`、Drone 源码相对路径，以及 Pi runtime 的复制品。
2. **工具命名。** 工具名用 `<领域>_<动作>` 小写蛇形，例如 `knowledge_search`；`research_*` 前缀保留给第一方研究流程。不得与已注册的工具重名（第一方插件之间由插件仓库的检查拦截；宿主会在资源诊断中列出第三方包的冲突来源并保留先注册者）。
3. **首次运行要诚实。** 未配置时，状态工具返回 `{ "status": "unconfigured", "next": "<设置命令>" }`，不能假装成功，也不能隐式创建 Vault 或配置。
4. **结果合同。** 产出研究结论的工具，结果必须遵守 `drone-result/v3` 的状态与红线（`ResultStatus`、`ResultRedline`），有证据的地方必须带读取回执。
5. **降级路径。** 每个工具在宿主能力缺失或依赖不可用时，必须返回结构化的 `degraded` / `incompatible` 结果（文本 + JSON），不能抛未处理异常、拖垮会话。
6. **外部副作用。** 写外部系统、删除、远程执行之前，必须通过宿主授权端口（`DroneHostPort` 中的授权请求），并在写后回读。没有授权端口的宿主（原生 Pi）上，这类工具必须改为只读或返回 `incompatible`。
7. **数据边界。** 不在包内、日志或 smoke 输出中写入凭据、Vault 正文、会话正文或 `results/`。
8. **编码尺度。** 遵守 AGENTS.md「编码尺度：不要过度防御」：只在信任边界校验，不写空 `catch`，不写没被要求的兼容层。

---

## 6. 依赖规则

### 6.1 宿主 → 插件

- 宿主只能依赖 Drone `plugins.lock.json` 中列出的**必需插件**；锁文件记录仓库、提交、版本和 tarball sha256，构建时必须校验哈希。
- 宿主代码只能通过插件的 `host` 入口（`@gyoungwe/<pkg>/host`）使用插件，不得深入引用包内路径。
- 锁文件之外的插件都是**可选插件**：宿主代码中不得出现对它们的 import、路径常量或包名硬编码，只能通过运行时发现（Pi 包加载、UI 插件扫描）接入。
- UI 插件从已安装 npm 包的 `plugin.manifest.json` 或 `ui/plugin.json` 中按 `entrypoints.ui` 通用发现；包名不属于宿主源码合同。

### 6.2 插件 → 插件

- 插件之间**不得**互相 import，也不得把另一个 Drone 插件写进 `dependencies`。
- 宿主能力继续声明在 `requires.hostCapabilities` 中，由宿主协商；对方不存在时走降级路径。
- API 1.3 候选的可选服务使用 `drone.requires` 的 alias → service/version 合同；这不改变禁止 plugin-to-plugin import/`dependencies` 的规则。`drone.provides` 只列本包 `desktopRuntime.operations` 的公开 JSON 操作名，不能放函数、包路径或授权对象。声明从同一份实际安装包来源解析，受 content hash 与启停生命周期约束；不能从 UI 清单建立第二套 provider catalog。
- `provider.inspect({alias})` 为 read，明确返回 available/absent/disabled/unavailable/incompatible/ambiguous；多个同版本 enabled 提供者必须拒绝选择，不能默认取第一个。`provider.read` / `provider.write` 接收 `{alias,operation,input}`；操作必须同时在提供者声明和实际 runtime 中存在，read 不得调用 write。版本是精确服务合同版本，不是 npm 版本范围。
- 服务在实际提供者 owner 内执行，原 caller、同一 live SDK session、原窗口批准和取消作用域由宿主决定。短调用 lease 必须排空并清理，已有 native/UI 绑定时共享同一 application owner，无其他绑定时该纯服务 owner 仅活本次调用，状态须显式持久化。嵌套调用携带 host-only source/operation 链，循环拒绝；函数和身份不经 JSON 传送。普通 JSON 返回值不授予文件、模型或任务写入批准；特权角色须另行提供真实不可伪造的回执与消费验证，本片没有开放。
- `provider.native({alias,operation,input:JSON})` 仅能从实际 SDK `message_start` / `tool_execution_end` 在途 native hook 调用。接收 native adapter 用 `nativeOperations` 声明 event/effect/inputSchema/resultSchema/execute；宿主只选同一 live SDK entry 已绑定的接收 attachment，缺失不可隐式 attach。实际 event 由私有 courier 传入，普通 operation/tool/command/bootstrap、普通 provider.read/write 和复制的 JSON event/nonce 均不能取得该来源。调用上限来自实际原 hook effect，read 不能升级 write；写操作仍经实际来源授权与写后回读，取消/换代/清理失败拒绝成功回执。此角色不授予文件根、模型、执行 consent 或科学证明，实际 host-queued 自动续作身份仍未实现。
- 共享的类型和合同只能放进 `@gyoungwe/plugin-api`，不得从另一个插件包里取。

### 6.3 聚合包

`research-suite` 这类聚合包是唯一允许捆绑其他插件的形态：它只做组合（`bundledDependencies` + `pi.extensions` 指向被捆绑包），自身不包含领域代码，也不得修改被捆绑包的行为。

---

## 7. UI 插件（L2）要求

1. 组件契约、样式纪律、性能和热重载规则全部以宿主的 `ui-plugins/SPEC.md` 为准；本节只补充包级要求。
2. `ui/plugin.json`：`droneUi: 1`、`name` 与包内 `id` 对应、`slots` / `contributions` / `headless` 至少声明一项；未知槽位或区域由宿主忽略并告警。
3. UI 插件只能通过 `window.DroneUI`（stores、hooks、公开 host API）取数据，不得直接请求 IPC 通道或访问 Node。
4. **页面接入优先级：** 优先挂到已有页面的区域（`panel.tab`、`settings.panel`、`knowledge.tab`、`home.section`、`skills.section`），只有完整的独立工作区才用 `rail.view` 新增导航入口，避免一级菜单膨胀。
5. 插件被禁用、卸载或加载失败时，所在区域必须恢复宿主默认状态（宿主已实现：页签回到「任务」，主区回到聊天）。

### 7.1 宿主预留接口（现状）

| 接口 | 状态 |
|---|---|
| 槽位：`chat.tool-call-card`、`chat.subagent-card`、`chat.todo-panel`、`panel.artifacts.card`、`panel.task.milestone-evidence` | 已有 |
| 区域：`app.background`、`app.overlay`、`chat.corner.*`、`chat.diff-sidebar`、`settings.panel`、`panel.tab`、`rail.view` | 已有 |
| 无头插件 `headless: true` | 已有 |
| 区域 `knowledge.tab`：知识库页的页签（与「总览 / 网络图 / 审阅 / 设置」并列） | 已有 |
| 区域 `knowledge.page`：知识整页贡献；无贡献/错误时宿主显示轻量默认页 | 已有；0.2.0 完整页面迁移候选待正式 GUI 验收 |
| 区域 `knowledge.surface`：设置、笔记、流程、Zotero、机构访问嵌入；`KnowledgeSurfaceProps` 通过公开 host mount 传递 | 1.2.0 API 候选 |
| 公开 `@gyoungwe/plugin-api/ui` 类型与 `window.DroneUI.knowledge` 服务端口 | 1.2.0 API 候选；授权/持久化仍由宿主负责 |
| 区域 `home.section`：新任务首页的卡片区 | 已有 |
| 区域 `skills.section`：技能与连接页的分区 | 已有 |
| 从任意已安装 npm 包的 `plugin.manifest.json` → `entrypoints.ui` 发现 UI 插件 | 已有 |
| 在安装确认和插件详情中展示 `permissions` 与 `tools` | 已有 |

---

## 8. 版本、兼容与发布

- **三个版本相互独立：** Pi 运行时版本、`pluginApi`（当前 1）、`resultContract`（当前 v3）。
- **插件版本：** 修复用 patch，新增工具或字段用 minor；删除或改名工具、改变结果形状用 major，同时需要宿主同步。
- **插件 API：** `@gyoungwe/plugin-api` 只增不删；需要删除或改名时，升到 `pluginApi: 2`，并保留一个版本周期的兼容。
- **发布：** 受保护的 `main` 手动发布单个 workspace 到 GitHub Release，tag 为 `<slug>-vX.Y.Z`。上传前干净安装并加载同一个 tarball；草稿回读核对 tarball 和 `SHA256SUMS` 后发布，再使用公开 HTTPS 地址核验字节和 tag 对应提交。已发布的版本不可覆盖，有缺陷时发新的 patch 版本。
- **宿主锁定：** 必需插件发布或提交后，宿主更新 `plugins.lock.json`（提交 + sha256），在干净 checkout 上不设 `DRONE_PLUGINS_DIR` 跑完全部检查。

---

## 9. 验收清单（每个插件变更都要过）

插件仓库：
- [ ] `npm run check` 通过（manifest、构建、类型检查、测试、smoke、干净安装、pack）
- [ ] `build:check`：从源码重新构建的产物与提交的完全一致
- [ ] smoke：从 `npm pack` 产物安装后加载，注册的工具与 `manifest.tools` 完全一致
- [ ] 降级测试：去掉所需的宿主能力后，返回 `degraded` / `incompatible`，没有异常
- [ ] `permissions` 与实际行为一致（例如有网络访问就必须声明主机名）
- [ ] README 写明用途、工具、权限和降级行为

宿主（插件被宿主加载或锁定时）：
- [ ] `plugins.lock.json` 已更新；干净 checkout、不设 `DRONE_PLUGINS_DIR` 时，`npm ci → fetch:plugins → lint → typecheck → test → check:arch → build → check:extensions -- --strict` 全部通过
- [x] 宿主独立性检查：源码扫描可选插件 import，并验证空插件安装根
- [ ] 真机：功能可见可用；禁用插件后界面回到默认状态

候选 API 1.3 的 `model.selection` / `model.generate` 仅对安装包实际 `permissions.network` 声明 `configured-services` 的 source 提供；不授权任意网络 URL。模型由真实会话/已有明确配置的模型偏好解析，不能回退 provider；每次 generate 都显示真实选择、输出预算、数据出口和可能费用，并单独取得批准。运行时不将思考、父对话或凭据交给插件；缺失用量/有效定价保持未知。该声明变化会撤销既有绑定，不能由 renderer 自报或旧授权暗中升级。

### 候选 canonical task 数据服务（尚未登记生产清单）

`pi-core` 的 `dist/managed-runtime.mjs` 复用同一 TaskSession/TaskController；清单已设置 `entrypoints.desktopRuntime`、`drone.taskGrants: "request"`、`drone.workspaceRead: "session"`、`drone.requires.knowledge`（`knowledge.binding@1`）与 `drone.consumes.acceptance`（`task.acceptance:` 前缀），尚未声明 `provides`。原生 Pi 仍只使用 `entrypoints.extension`。候选 `task.runtime@1` 数据操作为 status(null)、pause({reason})、advanceStage(null)、takeReport(null)；status 返回 `{snapshot,render,storage}`，其他操作 await 同一 actor，advanceStage 另返回真实 advanced，takeReport 另返回一次性的 report。snapshot 只投影任务/里程碑/预算/待处理操作的可展示字段，不输出 executionConsent、writeRoots、compute、planApproved 或 proof。

状态仅由实际 SDK native attachment 建立，app 无选定会话或该 SDK entry 未 attach 时明确不可用，不猜测焦点会话。own namespace/current branch 的 records 经过真实回读，memory/deferred 不伪装 durable，写失败/取消后的 needs-reopen 不能被 SDK reload 清掉。完整 native 工具、文件验收、一次实际任务授权、host-queued 自动续作和旧 startup 删除仍未完成；此数据切片不得作为完整插件切换或正式安装包 GUI 验收。

### 原始二进制状态（未发布 API 1.3 候选）

`permissions.filesystem` 的 `binary-state-read` / `binary-state-write` 独立于 application-state 与 files 权限；write 仅隐含 binary read。宿主每次 activation 另选目录并交付 `kind: "binary-state"` opaque root。JSON/file root 不可用于 binary 端口，binary root 亦不提供 JSON 或文本权限。

`state.readBinary({root,path})` 返回 missing/version:null 或 value/base64/version:SHA256。`state.writeBinary({root,path,base64,expectedVersion,assertAbsent})` 仅在该文件父目录持有真实 `state.reserve` 独占租约、用户逐次批准、raw-byte CAS 与最多 8 个同根 absence 条件满足后原子替换，并回读确认。decoded 上限固定 4 MiB；超限明确拒绝，不自动转换、拆分或改变原库。二进制内容不透明，批准页展示实际 scope、路径、旧/新 SHA、字节数和 absence 条件，不能冒充逻辑 diff。

提交点前取消保留原字节并清理本次临时文件；提交点后取消/回读失败返回 `EBINARYWRITEOUTCOMEUNKNOWN`，新的合法 caller 须回读 SHA 核对，不能盲目重试。临时文件清理失败保留 writer lease。原 SQLite schema、备份、WAL/SHM/journal 拒绝及领域恢复由插件维护；此合同本身不证明 Inquiry 完整迁移通过。

### 通用已批准文件二进制快照（候选 1.3）

`files.readBinary({root,path})` 仅使用已实际批准的 files root 和受限相对路径，read effect，不新增权限标志，不接受 JSON state / binary-state root。返回完整 `{base64,sha256,bytes,version}`，原字节最多 8 MiB、base64 最多 11184812；超限、文件/目录身份改变或取消明确失败，不截断、不返回迟到快照。hash/version 是数据，不能当作写入/执行/科学证明授权。

插件自己运行 canonical 文件验收算法；当前 magic/hash 读取切片不等于真实 PDF DOI/title 身份验收。`pi-core` 的 PDF Worker/依赖仍需迁到同插件真实 resource 解析器，不能从 guest 开 Node Worker 或从宿主 app.asar 猜依赖；全 managed 文件接受闭环和生产 owner 切换仍未完成。
