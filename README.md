# Browse Agent

桌面浏览器 Agent。左侧持续对话，右侧真实 Electron 网页；每个对话拥有独立标签页与草稿，共用 Profile 的对话可复用登录态。执行完成、失败或停止后，仍保留网页并接受下一条需求。

## 启动

使用 Node 24（24.12 及以上）和 pnpm 11.25.0，启动 Docker Desktop：

```sh
pnpm install --ignore-scripts --frozen-lockfile
pnpm env:init
pnpm browser:install
pnpm infra:up
pnpm dev:desktop
```

首次安装 Electron，先审查 `node_modules/electron/install.js`，再显式执行安装器。`pnpm dev` 与 `pnpm dev:desktop` 是同一入口；默认 UI、API、gateway、worker 都走新 workbench。根路径直接显示持续对话，没有 `/legacy` 分流。

`.env` 中设置 `PBA_MODEL_MODE=pi`、`PBA_ALLOW_MODEL_CALLS=true`，并提供 provider、model ID、Base URL 和本地 API Key 后，默认桌面启用真实模型。配置见 [.env.example](.env.example)。`pnpm model:check` 只检查配置；发送任务才会调用模型。Key 不得写入 VITE 变量、日志或 Git。

| 服务               | 地址                    |
| ------------------ | ----------------------- |
| Web                | http://127.0.0.1:5175   |
| API / 浏览器网关   | 127.0.0.1:34100 / 34101 |
| 桌面 CDP（仅本机） | 127.0.0.1:9433          |
| Temporal UI / gRPC | 127.0.0.1:8233 / 7233   |
| PostgreSQL         | 127.0.0.1:55433         |

默认桌面使用 `wb_desktop` schema/queue；浏览器资料和日志存于忽略 Git 的 `.data/workbench-desktop`。历史旧版资料仍保留在原位置，不自动导入旧任务、检查点或登录身份。

## 交互与权限

创建对话时选择 Profile。不同对话的网页与模型上下文独立；相同 Profile 的 Cookie 和站点存储共享，因此退出登录也会影响同 Profile 的其他对话。

执行中发送消息会打断当前决策，重新观察后按新要求继续。暂停和人工接管期间，追加消息只保存；点击“继续执行”才恢复。人工接管交接完成后才能操作网页。审批保存原动作，批准后恢复原动作；结果未知时先核实，不能自动重复提交。

L0 普通浏览自动执行；L1 普通填写按站点授权检查；L2 敏感操作需要确认；L3 高危操作由人工在官方流程完成。ChatGPT 普通发消息仍需要站点授权或单次审批，登录与验证码始终人工处理。

真实模式默认允许公开 HTTPS 网页及资源，URL 和 DNS 检查阻止本机、私网地址及带凭据的 URL。配置 `PBA_BROWSER_PUBLIC_WEB=false` 或显式 `PBA_BROWSER_ORIGINS` 可恢复站点白名单模式，资源源通过 `PBA_BROWSER_RESOURCE_ORIGINS` 配置。DNS 检查与浏览器连接目前分开执行，生产部署仍需要网络出口隔离以覆盖 DNS 重绑定。页面文字属于不可信内容，不能更改用户指令或权限。

## 模型与额度

Pi Agent Core 驱动唯一工具循环；Runtime 管理租约、审批、进度与账本；Temporal 持久调度；browser-worker 是唯一浏览器执行网关。真实模型使用原生 tool calling 和 SSE，不经过旧 JSON 决策循环。

每轮默认最多 20 次模型请求、100000 Token。请求前保守预留，收到供应商终态 usage 后结算；中断且用量未知时保留预留，恢复不会重置本轮额度。未配置可信单价时，界面显示 Token 用量和“金额待核实”，不把 SDK 的零价格当作免费。超时或用量不足进入人工处理，保留当前页面。

模型会收到持久账本中的剩余请求次数。最后一次请求预留给有证据的完成、澄清或明确接管，不再派发新的浏览器动作；任务尚未完成时必须说明，不自动追加预算。该预留只针对请求次数，Token/金额不足仍可能更早停止，完成判定不会因预算不足而放宽。

## 链路追踪与排错

重启工作台后默认将结构化追踪写入当前桌面数据目录的 `diagnostics/`，可串联 API → Outbox/Temporal → Worker → 模型/工具 → 浏览器网关 → Electron，并关联数据库事务、页面验证和业务结果。日志不保存提示词、页面正文或凭据。

```sh
pnpm diagnose --run <runId> --summary
pnpm diagnose --run <runId> --tree
pnpm diagnose --run <runId> --errors
pnpm diagnose --run <runId> --slow 500
pnpm diagnose --trace <traceId> --json
```

工作台显示当前 Run ID；消息 API 返回的 `id` 也是 Run ID。HTTP 响应头及界面 HTTP 错误中的 `x-pba-trace-id` / Trace ID 可用于定位请求。报告提供 Run 质量摘要、带 Span 证据的故障线索、完整度检查、阶段耗时、模型首事件/首次输出指标和等待/未知结果；HTTP 200 不代表任务成功，未闭合也不代表动作未发生。自定义数据目录时可用 `--dir` 指定诊断目录。配置、覆盖范围及隐私/轮转边界见 [链路追踪说明](packages/diagnostics/README.md)。

日志保留维护：`pnpm diagnose --prune` 预览按 7 天 / 256 MiB 策略筛选的旧日志，确认后加 `--apply` 才会删除。保护存活进程和近期写入文件，容量是尽力目标；没有后台自动清理，不影响数据库或 Profile。

## 本地验证

```sh
pnpm check
pnpm test:local
pnpm --filter @pba/web exec vite build
```

`pnpm test` 与 `pnpm test:local` 是同一入口，顺序运行 unit、browser、runtime、recovery、desktop、ui 六组；统一强制 mock 并关闭付费调用。数据库、Temporal 和 Chromium 需可用；原生测试还需已安装 Electron 的桌面环境。测试使用临时 Profile、独立 schema/queue 和端口，不操作日常桌面。分组入口及报告见 [测试说明](docs/testing.md)。

`pnpm dev:workbench` 启动同一工作台的模拟演示，使用 `wb_local` 数据；输入“模拟登录，填写草稿 Alpha”“三轮聊天”等本地测试需求。此手动演示仍占用默认端口，启动前先关闭普通桌面。自动测试会分配独立端口。真实模型验收需单独授权，不在任何默认测试中调用付费服务。

R6 已移除旧采集 API、JSON 决策与旧 Pi 循环、旧 workflow、历史页面、旧代理桥接和对应命令。保留 [技术架构](docs/technical-architecture.md)、[实现索引](docs/architecture.md)、[开发计划](docs/development-plan.md) 和 [测试说明](docs/testing.md) 作为当前开发入口。旧本地数据库和登录资料没有删除或迁移。

本机验收不等于生产上线：其他网站能力、多用户认证、签名安装包和运维隔离尚未完成。
