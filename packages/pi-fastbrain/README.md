# @gyoungwe/pi-fastbrain

原子写辅助代码在构建时内联，无需另装运行时或其他扩展。

可选的 Pi 任务辅助扩展。安装后默认关闭。用 /fastbrain 选择 local、jev 或 off。/fastbrain-status 仅显示 mode 和 keySet。

## 模型与凭据

- local 沿用 drone-laya-zh-en-v1 和 onnxruntime-node 1.31.1，复用 Pi 用户目录的 drone/local-laya。首次下载前在 Pi 确认。安装器按清单校验五个模型文件和当前平台运行时的大小与 SHA-256，原子替换安装目录。支持 darwin-arm64、linux-x64、win32-x64、win32-arm64。
- jev 只连接 TypeSafe System One 官方服务。在选择前经下方公开配置接口保存密钥。不要在聊天、命令参数或环境变量中传入密钥。
- 配置位于 Pi 用户目录下的 pi-fastbrain/decision-model.json。credentials.json 单独原子写入，权限 0600。删除密钥使用 setKey(null)。关闭后保留凭据。未配置 mode 时不启用。

## 集成

从 @gyoungwe/pi-fastbrain/config 导入 openConfig，传入返回 Pi 用户目录的函数。read()、setMode("local" | "jev" | null)、setKey(string | null) 都异步返回 { mode, keySet }。不得向会话事件、日志或配置快照写入密钥。

原生 Pi 自动加载入口。pi-fastbrain:classifier/v1 接收 {v:1,answer}，同步返回分类器名和各决策点开关，凭据在请求时解析。pi-fastbrain:decide/v1 接收 {question,input,answer} 并返回判定 Promise。六个问题为 catalog-classify.v1、bot-dispatch.v1、routine-screening.v1、recall-gate.v1、recall-rerank.v1、memory-write-gate.v1。pi-fastbrain:corpus/v1 与 pi-fastbrain:outcome/v1 记录脱敏样本和反馈，语料采集默认关闭。Vault 候选经 pi-knowledge:recall-candidates/v1 请求，只查询已信任项目和用户明确要求的共享知识。

无会话的客户端可从 @gyoungwe/pi-fastbrain/service 导入 openService(agentDir)，用 screen 做计划任务筛选，退出时调用 localLaya.dispose()。客户端只可在用户确认后调用 localLaya.install()。手动校准运行 node dist/calibrate.mjs <样本文件> [最低准确率]。
