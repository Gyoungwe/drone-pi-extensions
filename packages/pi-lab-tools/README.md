# @gyoungwe/pi-lab-tools

The AGY provider uses the native Pi loader’s `@earendil-works/pi-ai` peer. For direct Node imports install both Pi peers at matching versions (tested with 1.9.0).

**0.1.0** (released alongside `Drone v0.35.0`, tag [`pi-lab-tools-v0.1.0`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-lab-tools-v0.1.0)). See [CHANGELOG](CHANGELOG.md).

Pure Pi extension providing remote SSH execution, public biological database queries, bioinformatics environment inspection and registry management (`conda`, `mamba`, `micromamba`, `uv`, `venv`, `system`), chat image display, and declarative bulk RNA-seq compute route planning.

Works standalone in plain Pi without any Drone host dependency; Drone `v0.35.0` bundles this release automatically.

## Install and configure in plain Pi

Packages in this repository are distributed as GitHub Release tarballs (not on the public npm registry).

- **Peer dependency**: `@earendil-works/pi-coding-agent`: `>=1.9.0 <2.0.0` (uses Pi 1.9 `systemPromptOptions.sections` to preserve Prompt Cache).

```sh
gh release download pi-lab-tools-v0.1.0 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-pi-lab-tools-0.1.0.tgz'
pi install ./gyoungwe-pi-lab-tools-0.1.0.tgz
```

Or download `gyoungwe-pi-lab-tools-0.1.0.tgz` from the [GitHub Release](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-lab-tools-v0.1.0) and run `pi install /path/to/gyoungwe-pi-lab-tools-0.1.0.tgz`.

Configuration notes:

- Works without dedicated settings. `PI_CODING_AGENT_DIR` overrides `<agentDir>` (default `~/.pi/agent`).
- **SSH hosts**: resolved via `pi-lab-tools:ssh-hosts/v1` when a host answers, otherwise read-only from `<agentDir>/drone/compute/hosts.json` and `~/.ssh/config`.
- **Tool exposure**: `show_image` is `exposure: "direct"`; all other tools are `exposure: "deferred"` (`domain.data-compute` or `domain.bio-databases`). In plain Pi enable `tool_search` (`"defaultTools": ["+tool_search"]` or `--tools +tool_search`), or pair with `drone-harness` to activate domains automatically.

## Entries

- `dist/index.readonly.mjs` (read-only `pi.extensions` entry, zero file-write or `child_process` APIs):
  - `ssh_hosts` (`domain.data-compute`, `deferred`, `readOnlyHint: true`)
  - `bio_db` (`domain.bio-databases`, `deferred`, `readOnlyHint: true`): read-only queries against NCBI E-utilities, GEO, UniProtKB, Ensembl, ENA/SRA (including `action: "samplesheet"` for GEO/SRA -> ENA -> `nf-core/rnaseq` v3.14+ CSV preview), NCBI Datasets v2 genomes (`datasets`), NCBI Taxonomy v2 (`taxonomy`), GBIF Species v1 (`gbif`), and BOLD v5 DNA barcodes (`bold`).
  - `show_image` (`domain.figures-presentation`, `direct`, `readOnlyHint: true`)
  - `compute_route` (`domain.data-compute`, `deferred`, `readOnlyHint: true`)
  - `task_list` & `task_read` (`domain.data-compute`, `deferred`, `readOnlyHint: true`): inspect background tasks and read UTF-8 paginated sanitized output logs.
- `dist/index.mjs` (full `pi.extensions` entry: execution, write, and session hooks):
  - `ssh` (`domain.data-compute`, `deferred`, fail-closed remote approval, up to 128 KiB single command payload)
  - `ssh_upload` & `ssh_download` (`domain.data-compute`, `deferred`): native SFTP/SCP file transfer via host bridge (`<= 50 MiB`, returns `bytes` and `sha256`, zero Base64 in context)
  - `task_start` & `task_cancel` (`domain.data-compute`, `deferred`): launch background commands locally in an isolated process group (`detached: true`) or via remote connector/SSH, and cancel only the target task's process group.
  - `bio_environment` (`domain.data-compute`, `deferred`, `readOnlyHint: true`)
  - `bio_env_registry` (`domain.data-compute`, `deferred`, persists to `<agentDir>/pi-lab-tools/bio-envs.json`)
  - `omics_fetch` (`domain.data-compute`, `deferred`, trusted-workspace only): `manifest` (GEO/SRA -> ENA `ena-runs.json` + `samplesheet.csv`), `fastq` (HTTP `Range` resumable download + streaming MD5 check + local `samplesheet.csv`), and `genome` (NCBI Datasets v2 `GET`-only ZIP + `PK\x03\x04` check + SHA-256 `dataset-receipt.json`).
  - `/run-on` command (`auto`, `local`, or `<host>`), on-demand `before_agent_start` `<pi-lab-tools>` platform/placement/transfer hints (omitted on pure conceptual/literature Q&A turns, latched once activated to preserve Prompt Cache), and `tool_call` guard blocking whole-file `read` on >4 MiB FASTQ/BAM/SAM/CRAM/VCF/FASTA/GTF files.
- `dist/lib.mjs` (package `"."` pure Node library export, zero `@earendil-works/*` imports, no `default` export).

## Events (`pi.events`)

| Topic | Payload (`v: 1`) | Fallback when unclaimed |
|---|---|---|
| `pi-lab-tools:ssh-hosts/v1` | `{ v: 1, claim(), reply(hosts) }` | Reads `<agentDir>/drone/compute/hosts.json` and `~/.ssh/config` read-only. |
| `pi-lab-tools:remote-policy/v1` | `{ v: 1, tool, command, host, cwd?, sessionId?, claim(), reply(verdict) }` | Warns on dangerous command patterns and asks via `ctx.ui.confirm`; fails closed when `!ctx.hasUI` or declined. |
| `pi-lab-tools:ssh-upload/v1` | `{ v: 1, host, localPath, remotePath, cwd?, sessionId?, maxBytes?, claim(), reply(result) }` | Fails fast with actionable standalone Pi CLI guidance to configure a host bridge or use local `scp`/`rsync`. |
| `pi-lab-tools:ssh-download/v1` | `{ v: 1, host, localPath, remotePath, cwd?, sessionId?, maxBytes?, claim(), reply(result) }` | Fails fast with actionable standalone Pi CLI guidance to configure a host bridge or use local `scp`/`rsync`. |
| `pi-lab-tools:task.updated/v1` | `{ v: 1, kind, taskId, title, host, status, startedAt, finishedAt?, elapsedMs, exitCode?, outputPreview? }` | Notification-only; works silently in plain Pi with no listener. |
| `pi-lab-tools:task.remote/v1` | `{ v: 1, taskId, title, host, command, cwd?, timeoutSeconds?, claim(), reply(handle) }` | Falls back to registered `ssh_hosts` execution with fail-closed remote policy approval. |

## Session Entries

- `drone-run-on-v1`: `{ v: 1, runOn: "auto" | "local" | { host: string } }` persisted via `pi.appendEntry`.

## Data Directory

- `<agentDir>/pi-lab-tools/bio-envs.json` (with read-only fallback to legacy `<agentDir>/drone/environments.json` and `<agentDir>/environments.json`).
- `<agentDir>/pi-lab-tools/tasks/<taskId>/{meta.json,output.log}` (sanitized background task metadata and output logs).

## Verification

```sh
npm run --workspace @gyoungwe/pi-lab-tools check
```

`check` runs `tsc` (`tsconfig.json` and `tsconfig.build.json`), deterministic `build:check` (including the read-only entry write/process import guard) & `build`, `vitest run`, and `scripts/smoke.mjs` (packed tarball install and Pi resource loader verification). At the repository root, `npm run smoke:pi-cli-extensions` verifies real Pi CLI installation and tool loading.

## Antigravity

支持 agy 1.5.30 的 `step_update.agent_response` 文本增量。只有 CLI 返回思考内容时才发送 Pi 思考事件；仅有 `thinking_tokens` 计数时不生成思考文本。

独立入口 `dist/agy.provider.mjs` 注册 `antigravity`。使用 Pi 1.7+ 和 agy 1.3.5+（支持 auto 模式和自定义 agent 排除内置工具）。先运行 `agy login`，用 `pi -e ./dist/agy.provider.mjs --list-models antigravity` 查看模型。按绝对路径 `AGY_BIN`、PATH、用户目录 .local/bin 查找。目录来自 `agy models`，读取失败时仅提供 CLI 默认模型。额度用尽可运行 `agy usage`。

每轮从临时工作目录启动无工具 agent，禁用 slash 扩展和 MCP 继承。模型通过 `<pi_tool>` 请求当前 Pi 工具，实际执行仍由 Pi 校验、审批。只在同一进程、同一会话和模型且上条回复 ID 匹配时续聊，其他情况重传 Pi 上下文。仅支持文本输入。

宿主可同步应答 `pi-lab-tools:agy-profile:v1`，返回 `home`、`geminiDir`、`appDataDir` 路径。`pi-lab-tools:agy-login:v1` 传入 Pi OAuth 回调，仅接收本地登录标记。未应答时使用用户自己的 agy 环境。

agy 版本探测、目录查询和推理仅继承 PATH、HOME、LANG、LC_*（排除含 INSPECT 或凭据字样的键）、TMPDIR、USER、SHELL。强制 AGY_CLI_DISABLE_AUTO_UPDATE=1。宿主提供隔离配置时覆盖 HOME、GEMINI_HOME、ANTIGRAVITY_APP_DATA_DIR，并设置 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1。

在本包源码目录运行 `node --experimental-strip-types scripts/verify-agy-tools.mjs`（Node 22.23，已登录且有额度）。它沿用推理的完整权限启动参数和禁用工具的 agent，在临时目录请求写入 probe.txt，退出时清理。仅当 init.tools 为空数组、agy 成功报告无工具、未观察到工具事件或额外文件时通过。验证会消耗一次请求，单次通过无法保证所有版本或工具都不可用。
