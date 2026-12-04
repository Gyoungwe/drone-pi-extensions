# 纯 Pi extension 约定

> 适用于本仓（[drone-pi-extensions](https://github.com/Gyoungwe/drone-pi-extensions)）发布的全部包（T729，2026-12-02 负责人定）。基线 Pi `1.7.0`（开发依赖、锁文件与 CI 均用它，peer 下限见第 7 节）。本仓只发布 Pi extension（扩展），没有“插件”这个概念：装进普通 Pi 就能用，不依赖 Drone 宿主；界面由 Drone 宿主自带，扩展不带界面。Drone 把本仓发布的扩展随 App 内置，和宿主跑在同一进程。
> 与 [PLUGIN-SPEC.md](PLUGIN-SPEC.md) 冲突时以本文为准；PLUGIN-SPEC 描述的托管模式（manifest、托管后台、宿主能力、UI 包）按 Drone 方案第 8 节逐单退役。

## 1. 配置：放进 Pi settings

- 读取：`pi.getSettings()` 返回全局与项目合并后的设置（Pi 的 settings schema 允许额外键）。扩展只读自己的键，不读别人的。
- **键名**：顶层键 = 包名去掉 scope，例如 `@gyoungwe/pi-knowledge` → `"pi-knowledge"`。值是对象，子键用 lowerCamelCase，例如：

  ```json
  { "pi-knowledge": { "dir": "~/Vault", "reviewMode": "manual" } }
  ```

- **环境变量覆盖**：可选，名字 = 顶层键与子键转大写蛇形，例如 `pi-knowledge.dir` → `PI_KNOWLEDGE_DIR`。优先级：环境变量 > 项目 settings > 全局 settings > 默认值。
- 每个键要有能在普通 Pi 里工作的默认值，或者在未配置时给出可读的“未配置”提示，不抛不可读错误。
- **替换带 Drone 名字的环境变量**：旧名只兼容到该包下一个大版本，读到旧名时在 README 写明并提示改名。

| 旧变量 | 使用包 | 新键 | 新环境变量 |
|---|---|---|---|
| `DRONE_KNOWLEDGE_DIR` | pi-knowledge、pi-core | `pi-knowledge.dir`（pi-core 改向 pi-knowledge 的读话题取，不再自己读） | `PI_KNOWLEDGE_DIR` |
| `DRONE_REVIEW_MODE` | pi-knowledge | `pi-knowledge.reviewMode` | `PI_KNOWLEDGE_REVIEW_MODE` |
| `DRONE_RESEARCH_WORKBENCH_ROOT` | pi-knowledge | `pi-knowledge.researchRoot` | `PI_KNOWLEDGE_RESEARCH_ROOT` |
| `DRONE_RESEARCH_SOURCE_DIR` | pi-research | `pi-research.sourceDir` | `PI_RESEARCH_SOURCE_DIR` |
| `DRONE_CONTACT_EMAIL` | pi-research | `pi-research.contactEmail` | `PI_RESEARCH_CONTACT_EMAIL` |
| `DRONE_REPLY_LANGUAGE` | pi-core、pi-research | 各自 `<包>.replyLanguage` | `PI_CORE_REPLY_LANGUAGE` 等 |
| `DRONE_TASK_WORKBENCH`、`DRONE_CONTAINER_RUNTIME` | pi-core | `pi-core.taskWorkbench`、`pi-core.containerRuntime` | 同规则 |

第三方服务自己的约定名（如 `ZOTERO_API_KEY`）保留，不改名。`/drone-init`、`/drone-doctor` 这类命令同样改成包自己的名字（如 `/pi-core-init`），旧命令名随大版本删除。

## 2. 数据目录

| 环境 | 位置 |
|---|---|
| 普通 Pi | 默认 `getAgentDir()/<顶层键>/`（通常 `~/.pi/agent/pi-knowledge/`）；用户内容目录（如知识库）只来自配置，不猜 |
| Drone | 同一路径：Drone 与 Pi CLI 共用 `~/.pi/agent/`。harness 把用户在 Drone 设置里选的目录写进 Pi settings 的对应键，扩展照常读键；旧版授权过的目录由 harness 迁移进 settings，文件不搬 |
| 项目级数据 | `<项目>/.pi/<顶层键>/`，只在项目受信后写 |

- 扩展自己负责原子写、损坏处理和写后回读（不再有宿主代写）。目录名不带 `drone`；现有 `.drone-inquiry` 一类目录随包的大版本迁移。
- 数据目录的根必须能从 settings 推出，harness 据此做存储登记（第 6 节），不需要扩展另报。

## 3. 扩展之间通信：`pi.events`

`pi.events` 是同一 Pi 进程内的总线：`emit` 同步分发、无返回值，`on` 返回取消函数。各包模块根独立，跨包只走总线，不互相 import；`/reload` 会解除监听，要在 `session_start` 里重新订阅。

- **话题名**：`<顶层键>:<名词>[.<动作>]`，全小写、点分，例如 `pi-knowledge:read`、`pi-core:task.authorized`、`pi-inquiry:host.compute`。前缀必须是发出方（或提供方）自己的包名，不发别人前缀的话题。
- **载荷**：普通对象，第一层必带 `v`（整数版本）。加可选字段不升 `v`；删字段、改语义、改类型就升 `v`，并在一个大版本内同时发新旧两版或同时接受两版。接收方遇到不认识的 `v` 忽略，不抛。
- **请求-应答**：载荷带 `reply(result)` 回调。应答方在处理函数里**同步**调用 `reply`（可以传 Promise），发出方 `emit` 返回后检查是否被应答；没人应答就走自己的回退路径（读 settings、环境变量或直接不做）。不设超时，不重试。
- **发出方不可验证**：任何已加载的扩展都能发任何话题。订阅方把载荷当未验证的断言；审批、项目信任和 cwd 只用自己 `session_start` 拿到的 `ctx`，不用载荷里传来的。
- **契约归属**：话题名、载荷 schema、版本历史和“没人应答时的行为”写在**发出话题的扩展**自己的 README 里（“事件”一节）。订阅方（包括 Drone harness）只按文档消费，不在别处复制 schema。

## 4. 会话记录与结果

| 用途 | 用法 |
|---|---|
| 不进模型上下文的持久数据（事实、状态卡、账本条目） | `pi.appendEntry("<顶层键>.<名词>", data)`，`data` 第一层带 `v`。恢复时只读 `ctx.sessionManager.getBranch()`，不读全部条目 |
| 工具产出的结构化结果 | 工具结果 `details`，必须是普通对象，第一层带 `v`；列表放进对象的字段里，不能用“数组加属性”（`{ v, ...details }` 展开和 JSON 文本都会丢掉数组上的属性）；需要随分支回放的状态放这里 |
| 进模型上下文的提示 | `pi.sendMessage({ customType: "<顶层键>.<名词>", details })` |
| 读写分级 | `annotations`：只读工具必须设 `readOnlyHint: true`；会删改用户数据的设 `destructiveHint: true`；访问外网设 `openWorldHint: true`。不再用 `drone: { readOnly, capabilities }` |
| 分组 | 通用底座包用 `namespace.name` = 顶层键；领域包用 `namespace.name` = `domain.<id>`（`<id>` 取自 Drone 能力层领域表），`description` 一句话说明用途 |
| 曝光 | 常驻底座工具（如 `pi-core`）用 `direct`；领域包工具统一 `deferred`，由 `tool_search` 或 `drone-harness` 按领域激活（普通 Pi 需开启 `+tool_search`）；只给编排脚本调用的 `codemode`；提问用户或编排其他工具的 `model-only`；撤回旧工具用 `hidden` |

Drone 宿主界面按 `customType`、工具名和 `details` 选渲染组件；这些格式就是扩展对外的契约，按第 3 节的版本规则维护并写进 README。

## 5. 只读入口

bot 子会话只加载扩展的只读部分。扩展这样声明（T732 定）：

1. **两个入口不重复注册。** 只读入口（文件名以 `.readonly` 结尾，如 `dist/index.readonly.mjs`）注册全部只读工具（`annotations.readOnlyHint: true`）和不写盘的钩子，不发应答类话题以外的写操作；完整入口（`dist/index.mjs`）**只注册非只读部分**。原因：Pi 默认加载 `pi.extensions` 列出的每个入口，`resource-loader` 的 `detectExtensionConflicts` 对不同入口注册的同名工具逐个报 `Tool "x" conflicts with …` 错误，完整入口若再包含只读工具，装上就报错。
2. **`pi.extensions` 列法。** 既有写工具又有只读工具的包列两个入口，默认全部加载就是完整功能，普通 Pi 不用做任何过滤。全是只读工具的包（如 pi-evidence、pi-analysis）**只列只读入口**，不挂一个什么都不注册的完整入口；库导出照常放 `package.json` 的 `exports`（`dist/index.mjs` 只作库，不进 `pi.extensions`）。不要在 `pi.extensions` 里用 `!` 排除入口：被包清单排除的文件，settings 过滤也选不回来。
3. **bot 子会话只选只读入口**，用 settings 的包资源过滤：

   ```json
   { "packages": [{ "source": "npm:@gyoungwe/pi-knowledge", "extensions": ["dist/index.readonly.mjs"] }] }
   ```

   主会话不需要排除任何入口。这条规则放在 Drone 主仓的内置扩展目录里。
4. 不写盘、但依赖完整入口进程内状态（所有权、密钥、租约）的工具放在完整入口，不标 `readOnlyHint`，如 pi-discovery 的 `discovery_list_kernels`。
5. 包的测试要覆盖：所有 `pi.extensions` 入口经 Pi `DefaultResourceLoader` 一起加载时没有诊断错误（即没有同名工具冲突），只读入口注册的每个工具都带 `readOnlyHint: true`。本仓 `scripts/pi-extension-load.mjs` 的 `loadPiPackage()` 同时检查这两条，包的 smoke 直接调用。

## 6. Drone harness 的接法

harness 是 Drone 主仓里随 App 内置的几个扩展，按本文消费各扩展的话题。下表的每一项在普通 Pi 里都没人接，扩展必须照样能工作。

| harness 提供 | 扩展侧怎么用 | 普通 Pi 下没人接时 |
|---|---|---|
| 凭据应答：应答 `<包>:credential` 请求，密钥来自钥匙串，不进 `process.env`、不进日志 | 需要密钥时先发请求 | 读 settings 或第三方约定的环境变量（如 `ZOTERO_API_KEY`）；都没有就报“未配置” |
| 宿主事件：发布扩展定义的话题，如 `pi-inquiry:host.compute`、`host.decision`、`host.task-terminal` | 订阅并写进自己的账本 | 账本只记录工具自己写入的内容 |
| 任务授权：订阅 `pi-core:task.authorized`，放行任务目录内写入 | pi-core 用 `ctx.ui.confirm` 问用户，同意后发话题 | 不发也行；写入照常走 Pi 自己的确认 |
| 计算工具：注册远程计算 / SSH 工具。约定名 `compute_rerun`（pi-inquiry 重跑）、`compute_sandbox_run`（pi-discovery 沙箱运行），参数与 `details` 写在各包 README | 发现 `ctx.tools` 里有约定名的工具时用 `ctx.executeTool()` 调用（经过权限门） | 只在本机执行，不能本机执行就明确报缺哪个工具 |
| 存储登记：按包名登记第 2 节推出的数据目录，用于盘点和备份 | 不需要做任何事 | 无 |
| 界面取数：订阅扩展的读话题（如 `pi-knowledge:read`），读 `appendEntry` 和 `details` | 按第 3、4 节提供读话题和结构化结果 | 无 |

约束：

- 扩展不得检测“是否在 Drone 里”来改变行为，只看话题有没有人应答、工具在不在 `ctx.tools`。
- 扩展不导入 `@gyoungwe/plugin-api`、Electron、Drone 源码或 `drone:*` 话题；harness 不导入扩展源码，只按扩展 README 里的契约消费。
- 例外：宿主可以导入包的 `"."` 库导出（如 pi-analysis 的 registry、comparator），前提是这些导出写在该包 README 的契约里，按第 3 节的版本规则维护；不得导入或调用扩展入口（`pi.extensions` 列出的文件、包的默认导出扩展工厂），也不得导入包内未导出的路径。
- 第三方扩展像原生 Pi 一样运行，同样只能通过本文的话题和 Pi 原生接口与 harness 交互。

### 6.1 和宿主交互的四条通道

对应 Drone 主仓 `docs/PI-INJECTION.md` 第 3 节。扩展只走这四条，不等宿主把对象塞进来。格式规则见第 3、4 节，这里只补宿主侧的约定。

| 通道 | 扩展侧做法 | 宿主怎么接 |
|---|---|---|
| ① 工具结果 `details` | `content` 必须是模型和终端都能读的文本，`details` 给界面用；不靠 `details` 传达模型要知道的信息 | 按工具名选组件渲染；没有组件时显示 `content` |
| ② `pi.appendEntry` | 状态卡、账本这类界面要看的数据写条目；不在 `sessions/` 下写侧车文件 | 订阅 `entry_appended` 实时收到 |
| ③ `ctx.ui` | 只用 `select`、`confirm`、`input`、`editor`、`notify`、`setStatus`、`setWidget`（字符串数组）；先查 `ctx.hasUI`，为 false 时走无界面路径；`custom` 只作终端增强，返回 undefined 时退回逐题对话框 | 宿主实现 `ExtensionUIContext` 渲染；终端专属方法为 no-op |
| ④ `pi.events` 请求 | 按第 3 节发版本化请求，无人认领就降级；结构化表单等富界面也走这里，宿主认领就由宿主渲染 | 宿主把自己的总线交给 loader，直接应答，不经内联扩展转发 |

- 通知只在 `agent_settled` 后发；运行中的提示走 `setStatus`。
- 包内不写「你运行在 Drone」一类提示；需要 Drone 专属文案时发请求，由宿主内联扩展注入。
- 扩展数据目录不用 `~/.pi/agent/drone/`，那是 Drone 宿主的私有目录。

## 7. Pi 版本与 peer 下限

- 基线 Pi `1.7.0`：根目录开发依赖、overrides、锁文件和 CI 的真实 Pi CLI 回归都用它。升级基线时这几处一起改。
- 各包 `peerDependencies["@earendil-works/pi-coding-agent"]` 的下限由包自己定：取包实际用到的 Pi 接口里最晚出现的那个版本，上限 `<2.0.0`。`annotations`、`namespace`、`exposure` 在 1.1.0 已有，只用这些的包下限保持 `>=1.1.0`；用到更新接口的包把下限提到对应版本，并在 README 写明原因。下限只升不降。
- 写事件处理者时按 1.7 语义：`before_agent_start` 是联合类型，空闲时 `pi.sendMessage(..., { triggerTurn: true })` 起的运行 `messageType` 为 `"custom"`、没有 `prompt`，处理者要显式决定这类运行做什么（通常只保持系统提示稳定，不当成新的用户问题）。运行开始期间 `pi.sendUserMessage` 不带 `deliverAs` 会丢消息，扩展一律带 `deliverAs: "followUp"`（空闲时会立即起新运行）。
