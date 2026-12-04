@AGENTS.md

## Claude Code 接手说明

- 宿主仓库在 `../Drone`。本仓（`Gyoungwe/drone-pi-extensions`）仅包含纯 Pi extension，所有改动遵循 [纯 Pi extension 约定](docs/PI-EXTENSION-CONVENTIONS.md)；跨仓切流用 Drone 仓的 `drone-maintenance`。
- 授权：CI（macOS/Linux）全绿后可以合并 PR 到 main；Windows 可忽略。未经明确授权不发布 GitHub Release、不打 tag、不推 npm。
- GitHub：`gh` 的 GraphQL 在部分环境会 403，失败时改用 REST（`gh api repos/Gyoungwe/drone-pi-extensions/pulls ...`）。
- 网络：npm 要走代理（绕过 no_proxy）；Node 的 fetch 需设置 `NODE_USE_ENV_PROXY=1`。
- 扩展约定：能力调用都在 hook/工具/命令内 `await`，只走 `details`、`pi.appendEntry`、`ctx.ui` 与 `pi.events` 四条通道；只读子入口（`dist/*.readonly.mjs`）严禁导入或打包任何写入/执行路径。
