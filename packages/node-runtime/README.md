# @gyoungwe/node-runtime（内部包）

`private: true`，不单独发布。扩展的构建脚本用 esbuild 把它内联进各自的产物，运行时不再 import `@gyoungwe/plugin-api/node/*`。

| 子路径 | 内容 |
|---|---|
| `text-safety` | `CONTROL_CHAR_RE`、`hasControlChar`（默认拒绝 C0/DEL/C1，支持 `allowTabNewline`/`includeLineSeparators`）、`isDisallowedControlOrInvisible` 与 `stripControlAndInvisible`；`src/index.ts`（`.`）同步导出纯文本安全守卫。 |
| `./binary-state-read` | 受限二进制状态文件的只读快照（不含写 API，只读入口可用） |
| `./binary-state-write` | 二进制状态的 CAS 写与写后回读；`writeJsonStateFile` 在其上做 1 MiB JSON CAS 写 |
| `./reservations` | 同用户资源预留（租约） |
| `./execution` | Docker/Podman 容器执行、执行回执存储与事务 |
| `./fs-atomic` | 原子写文件与 JSON（含 `mkdir`/`mode`/`verify` 选项；只读入口严禁引入） |
| `./path-safety` | 路径边界校验、符号链接/悬空符号链接逃逸拦截与受信任目录解析（纯只读） |
| `./json-guard` | 对象与受限文本守卫、JSON 安全读取（纯只读） |
| `./pi-settings` | `~` 路径展开、Pi agent 目录解析、带 legacy 追踪的设置读取与语言解析（纯只读） |
| `./error-message` | 未知异常对象转可读错误文本（纯只读） |

## 来源

- 原样取自 Drone 仓库 `packages/plugin-api/src/node/`，版本 `@gyoungwe/plugin-api` 3.0.0（tag `plugin-api-v3.0.0`，提交 `92d4a8bcd032c5e677c6f1d3c683f1970e9d8caa`；`src/node/` 最后一次改动是 `95e91f8abcc089432f2f66b65d710c38679b908b`，与该 tag 内容相同）。
- 许可：MIT，原文见本目录 `LICENSE`（取自 Drone 仓库）。原文件没有单独的版权头。
- 为满足本仓 400 行结构棘轮做的拆分，行为不变：
  - `execution.ts` 的进程、参数和运行目录辅助函数拆到 `container-process.ts`，由 `execution.ts` 原样再导出。
  - `binary-state.ts` 拆成读、写两个模块（T748），只读入口打包时不带写 API。
  - `../runtime.js` 里用到的 6 个类型按结构复制到 `contracts.ts`，本包因此不依赖 `@gyoungwe/plugin-api`。

plugin-api 已停止维护，这里的代码以后只在本仓改。
