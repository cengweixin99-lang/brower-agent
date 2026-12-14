# 本地回归入口

使用 Node 24、pnpm 11.25.0。先按根 README 安装依赖、Chromium、Electron，并启动 `pnpm infra:up`。测试不需要模型 Key，也不需要登录 ChatGPT。

```sh
pnpm check
pnpm test:local
pnpm --filter @pba/web exec vite build
```

`pnpm test` 等价于 `pnpm test:local`。聚合入口顺序执行下列六组，任意组失败即以非零码结束；每组日志和汇总在 `.data/evals/acceptance-*/`，最近完整报告为 `.data/evals/latest.json`。中断只保留 progress.json，不算验收通过。

| 分组               | 内容                                                                         | 依赖                                     |
| ------------------ | ---------------------------------------------------------------------------- | ---------------------------------------- |
| pnpm test:unit     | Pi provider 本地 SSE、上下文、超时/取消、用量、配置、契约、权限与启动器      | Node                                     |
| pnpm test:browser  | ChatGPT DOM 契约、光标、滚动、API 延迟启动重连、工作区原生流式网络           | Chromium                                 |
| pnpm test:runtime  | 会话隔离、持续对话、暂停接管、原动作审批、未知结果、进度、费用、三轮完整问答 | PostgreSQL、Chromium                     |
| pnpm test:recovery | SIGKILL、冻结进程、数据库断连、outbox 重投、页面实例丢失与登录恢复           | PostgreSQL、Temporal、Chromium、Electron |
| pnpm test:desktop  | 当前工作区用例在真实原生标签上重跑                                           | PostgreSQL、Electron                     |
| pnpm test:ui       | 完整隔离桌面：输入需求、身份复用、打断接管、审批核实、进度和费用刷新         | PostgreSQL、Temporal、Electron           |

脚本 `scripts/test-local.mjs` 是套件清单和测试环境的唯一入口。它覆盖 `.env` 与父进程的真实模型开关为 mock/false，移除测试进程中的提供商 Key。provider 契约测试仅连接临时本地服务；本地 fixture 的请求和 Token 为合成数据，不能当作真实能力或费用证据。

原生 UI 回归自动分配端口、schema/queue 和临时 Profile，不连接日常桌面。结束时停止测试进程，只删除本轮创建的测试 schema 和资料，保留日志/截图。手动 `pnpm dev:workbench` 是演示入口，不是测试的前置步骤。

定向调试可使用 `node --env-file=.env --test <文件>`，但涉及原生 UI 的两个测试必须通过 `pnpm test:ui`，否则主动拒绝运行。代码变化后至少运行相应分组与 `pnpm check`。新增测试需加入套件清单；`check:architecture` 检查测试遗漏、旧入口、包导出和依赖边界。

### 数据库借出连接故障回归

`tests/workbench-database.test.ts` 注册在 runtime 组。每例使用独立 schema、子进程和诊断目录，覆盖查询之间的事务空闲超时、SIGSTOP/SIGCONT、回滚连接失效以及初始化事务被终止。测试只缩短该测试事务的本地超时，不修改数据库全局设置；终止后端时严格限定本例的 schema/application_name。验证进程存活、事务回调不被重放、失败写入不可见、坏连接被移除、后续事务可提交、监听器不累积及脱敏 Trace 关联。

```sh
PBA_ALLOW_MODEL_CALLS=false PBA_MODEL_MODE=mock PBA_EXECUTION_MODE=mock node --env-file=.env --test tests/workbench-database.test.ts
```

### 执行生命周期回归

`apps/worker/scripts/workbench-lifecycle.test.ts` 已注册到 recovery 组，使用独立 Temporal queue 和模拟 activity，不访问模型、浏览器或业务数据库。测试以真实墙钟运行 181 秒，确认健康活动超过旧的三分钟限制后仍只有一次执行，并验证取消信号能够到达仍在心跳的活动。它验证调度生命周期，不代表完整 Agent 长任务验收；因此 recovery 组会增加约三分钟耗时。

当前 activity 的 start-to-close 安全上限为五小时，容纳 Pi 每执行段最多 64 次、单次最多 180 秒的模型请求以及观察、工具和落盘开销。该上限不是目标运行时长，也不增加 Run 的 Token 或请求额度；失联检测仍使用十秒心跳超时。人工等待结束当前 activity。暂未引入主动检查点切段；未来增加切段需另行验证原工具调用恢复和累计预算。

真实模型验收必须另行明确范围、请求数和 Token 预算，并单独记录自主执行与人工介入；不能从本地测试命令进入付费模式。

### 只读恢复与正文完成校验

`tests/workbench-reading.test.ts` 使用独立 schema 和本地网页，验证空页有界重试、验证页排除、读取失败后保持运行、续读游标绑定、完整覆盖及引用校验。正文按同一 URL、内容版本和连续区间累计；仅打开页面、读取搜索摘要、遗漏中间片段、重复读取同一 URL 均不能满足“两篇正文”。模型侧拒绝过早 `finish_task` 后继续执行，Runtime 在写入 `completed` 前再次检查持久化回执。普通工具结果的上下文裁剪不得截断正文分块，另由 agent context 测试保护。

```sh
PBA_ALLOW_MODEL_CALLS=false PBA_MODEL_MODE=mock PBA_EXECUTION_MODE=mock node --env-file=.env --test tests/workbench-reading.test.ts
```

导航及正文读取单次动作最多尝试两次；失败回执交回模型选择其他来源。已派发只读操作在恢复时可以重新读取，表单提交等有副作用操作仍按未知结果核实。读取证明针对当前渲染出的正文快照，不代表隐藏内容、无限滚动或下一页也已读取；阅读数量目前从明确的阅读指令中识别，尚不是通用的任务语义验证器。

### 上下文整理与持久化记忆

Pi 的 `prepareRequest` 通过统一 ContextManager 组装模型上下文。原始工具检查点不改写；系统及工具声明按 Pi 的有序更新规则处理，当前指令和 Runtime 状态独立保留。阅读/搜索投影由实际动作触发，正文已在工具结果中时不再复制页面正文和 DOM；需要操作控件时调用 `inspect_page` 获取新的目标。

预算依据配置的模型窗口，预留输出及安全余量，使用带实际用量校准的保守 Token 估算（不是精确 tokenizer）。超过软阈值后，在完整工具交互边界生成阶段摘要；最新工具批次保持完整。摘要模型调用经过原有计费准入，不拥有浏览器工具。数据库 schema 6 的 `contexts` 保存当前摘要版本、覆盖范围、前缀哈希、模型调用 ID 和整理状态；保存受 epoch 和版本校验保护。恢复时只有前缀一致才跳过已压缩记录。摘要属于不可信研究记忆，不能代替审批、操作回执或完成证据。

`read_saved_source` 和 `search_saved_sources` 仅访问当前 Run 的成功正文回执，不能跨任务或读到尚未保存的区间。网页原文仍可回查。摘要生成失败或必要信息超出容量时，使用独立的 context 暂停原因，保留检查点并允许继续，不转成人工浏览器接管。

压缩也检查剩余额度可承受的输入预留，沿用计费层的保守字节计算，不降低准入标准。金额预算按输入/缓存最高单价和输出预留计算，未知用量仍占用额度；摘要后重新检查。接近预算下限时保留收尾请求，仍须通过完成校验，不自动加额。摘要输出截断或格式无效最多重试一次，重试也计费；传输失败不据此盲目重发。

`packages/agent/src/pi/context-manager.test.ts` 覆盖多次压缩、近期正文、原始检查点、取消和摘要引用校验；`tests/workbench-context.test.ts` 验证摘要提交后中断恢复、计费、来源隔离、用户修正使旧写入失效及暂停控制权。

```sh
node --test packages/agent/src/pi/context-manager.test.ts packages/agent/src/pi/workbench-context.test.ts
PBA_ALLOW_MODEL_CALLS=false PBA_MODEL_MODE=mock PBA_EXECUTION_MODE=mock node --env-file=.env --test tests/workbench-context.test.ts
```
