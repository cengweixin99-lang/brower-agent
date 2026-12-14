# 架构入口与实现差距

日期：2026-11-18。

后续开发以 [技术架构](technical-architecture.md) 为唯一目标基线，按 [重构开发计划](development-plan.md) 实施。用户已确认无需兼容旧版。架构目标、实现范围与验收证据分别记录，不能将设计文档当作实现证明。

## R0–R6 当前代码

默认 `pnpm dev` / `pnpm dev:desktop` 已切换新链路；`pnpm dev:workbench` 强制模拟模型。每个 Conversation 独占 BrowserSession（标签组与页面状态），多个对话可显式共享 Profile（登录态）；Run 结束不关闭页面，不禁止后续消息。默认桌面依据模型启用配置装配真实 Pi provider 或模拟 provider；两者共用同一工作台和核心循环。

| 职责                   | 实现入口                                                                 |
| ---------------------- | ------------------------------------------------------------------------ |
| 命令、状态与控制权规则 | `packages/runtime/src/domain`、`application`、`ports`                    |
| 实体契约与数据库       | `packages/contracts/src/workbench`、`packages/persistence/src/workbench` |
| HTTP 与调度装配        | `apps/api/src/workbench`、`apps/worker/src/workbench`                    |
| Pi 唯一模型工具循环    | `packages/agent/src/pi/workbench.ts`                                     |
| 网关及独立工作区       | `apps/browser-worker/src/workbench`、`packages/browser/src/workbench.ts` |
| 原生页面与前端         | `apps/desktop/src/main.ts`、`apps/web/src/workbench`                     |

当前已验证页面隔离、Profile 复用、多轮执行、停止、同 Run 追加消息打断、暂停/继续，以及人工编辑/模拟登录后继续。控制规则位于 runtime domain/application；网关独立于 Temporal 排空在途输入并确认原生控制状态，迟到结果受 epoch 隔离。Pi 提供 request_handoff 工具，不再用普通消息隐式抢回控制权。R3 增加独立权限服务与审批/核实投影，批准直接恢复原 Pi 工具调用；R4 已覆盖本机进程故障恢复；R5 接入逐轮完成证据、ChatGPT DOM 适配与模型费用账本。R6 已删除旧采集/任务 API、两套旧循环、旧 workflow 和历史 UI，未保留旧协议解释器。页面观察校验独立在 contracts/observation，模型配置与 PiModel 端口不再依赖旧运行协议。

### R3 权限与原工具调用

- `packages/policy/src/workbench.ts` 是纯策略；网关从真实 DOM 提取目标和表单事实。可访问网站列表与普通操作授权列表分离。本地 fixture 显式授权 L1，真实 ChatGPT 普通聊天可通过明确站点配置授权；L2 逐动作审批，L3 不提供自动执行批准入口。
- `packages/runtime/src/application/permissions.ts` 管理 Action/Approval/Reconciliation 事务。审批绑定目标文档、Profile、页面、表单内容摘要、用户指令序号和有效期。身份状态只计算哈希，不将 Cookie 或 localStorage 原文写入动作账本。
- Pi 在工具执行前保存含原 assistant/toolCall 的检查点。待审批动作冻结这段 continuation；批准后网关按保存的 request 派发，先回填原 toolCallId 的工具结果，再调用 Pi `continue()`。没有把“同意”作为新提示让模型重选动作。
- 原动作在审批期间变更、授权到期或被停止时取消；拒绝回填 denied。对未知结果单独追加人工结论和依据，保留原 unknown 回执。未知状态不自动重发，新 Run 也不能绕过隔离；核实后还需显式继续。
- 原生页面不可见时，不派发鼠标点击；保存 ready 动作并暂停，用户切回此对话后显式继续。该分支与审批共用原动作恢复，不让模型重选。
- 新 schema 版本 5 保留浏览器实例与恢复投影，并增加模型请求和预算表，保留现有 Profile。真实网站策略尚未验收，不据此宣称通用网站操作安全或 exactly-once。

## R4 已接入的持久恢复边界

`application/recovery.ts` 处理执行代次与账本恢复，仍通过 browser-worker 的串行队列获得浏览器静止确认。Temporal 只负责活动重试；活动失败本身不释放浏览器租约。Pi 恢复保存的 transcript 和原工具结果，不重新提示模型选择已保存动作。检查点确认与动作回执消费在同一事务中完成。

API 对同一 Run 使用固定 workflowId 并禁止重复启动已完成的 workflow。worker 网络/存储异常保留在重试路径，孤立的 dispatching 转为需核实的 unknown；普通业务拒绝不会无限重试。测试入口通过可注入执行边界实施真实 SIGKILL，生产 worker 不装配文件屏障。

`browser-worker/workbench/reconnect.ts` 在网关串行队列中协调重连，`WorkspacePages` 只管理浏览器连接和页面绑定。断线先由 runtime 撤销 epoch、暂停 Run、使未派发动作的旧引用及审批失效；已派发无回执的动作进入 unknown，保留原 actionId/toolCallId。重连成功不自动恢复执行，用户核对页面并明确继续；未知结果必须先人工核实。

原生 Tab 有独立实例 ID。网关退出时保留活页面，重新附着验证实例一致；Electron 或 renderer 被杀后重新创建目标，复用持久 Profile，仅重新打开最近保存地址。Session 的 `reconnecting / retained / recreated` 投影让前端明确提示页面内存丢失；不会用截图或重载页面冒称恢复原 DOM。不同对话分别恢复，各自工作区仍隔离。

本机隔离结合 PostgreSQL 进程锁、磁盘 owner PID 和原生桥接 owner ID。即使数据库连接断开，仍活着（包括 SIGSTOP）的旧网关也不能被替换；旧网关收到失锁通知立即退出。该证明只适用于同一主机，不是多机租约或跨机器 exactly-once 保证。

`pnpm dev:workbench` 对异常退出的 gateway/API/worker/Electron 做有界退避重启，连续快速失败最多重试五次；正常关闭桌面退出应用。Profile 目录不会因重启清空；登录态通过浏览器持久分区保存，无头模式另在本地忽略目录保存 Cookie 快照，不写入业务账本。网站自行失效的登录仍须重新登录。

验收入口 `pnpm test:recovery` 包含真实网关 SIGKILL、POST 后落库前/后的故障窗口、完整 Electron SIGKILL、renderer crash、冻结网关加数据库断连、无头浏览器替换和启动器重试；只用模拟 provider 和本地站点。更多站点与长任务能力仍需单独验收。

## R5 动态观察、进度和完成证据

- `browser/chat-page.ts` 路由本地 fixture 与独立的 `browser/chatgpt-page.ts`。后者使用 ChatGPT 的消息角色/ID、ProseMirror/textarea 输入、发送/停止按钮及回复工具栏，不依赖 fixture 专有属性。首轮派发后结合新增用户消息，把草稿线程绑定到 `/c/id`；无关会话切换不继承计划。登录、验证、回复错误、消息 ID 缺失/重复或 DOM 不可识别均转人工。R5 初验为离线 DOM 契约；R6 已核实当前真实站点的无固定 ID 输入框、中文发送和 search-unit 消息结构。
- `runtime/application/progress.ts` 管计划、派发绑定、观察预算与无进展；`domain/chat-verification.ts` 纯函数核对证据。`chat_plan` 保存问题，`chat_send` 在同一派发事务中绑定唯一 turnId/actionId。换 toolCallId 也不能重新提交已派发轮次；回执丢失复用 R4 原动作恢复。
- 初始 `loading` 与真实错误、登录、验证码、歧义 DOM 分开。浏览器观察和计划预检在一个 10 秒期限内每 250ms 只读检查就绪，并重新核验控制代次；停止无需等满期限。就绪之后重新采集目标，超时才接管，不重放导航/提交，不用模型轮询。流式回复的 busy 状态不视为初始加载。
- 每轮区分 pending、sending、sent、verified。必须看到本次新用户消息、紧随其后的新助手回复、明确流式结束，且回复在两次观察间稳定至少 250ms（ChatGPT 为 1000ms）。旧回复、草稿、部分流和其他用户消息之后的回复均不能冒充完成。模型提前结束时 runtime 转人工接管，不保存虚假成功结论。
- `agent/pi/workbench-context.ts` 裁剪普通历史及成对工具消息，保留 Pi 的全部有序 system 更新。发送与预算预留前用 Pi `collapseSystemMessages` 合并有效规则与工具定义，避免重复声明膨胀。完整检查点仍保存，不能裁掉待恢复原工具调用。通用页面文本最多 6000 字符、控件最多 100 项；ChatGPT 就绪时只提供当前聊天与输入控件，排除私人侧栏与无关正文。聊天保留最近 12 条有界片段，进度证据另行保存；序列化请求超过 64000 字符先接管。
- `agent/pi/workbench-stream.ts` 限定首事件 60s、流式空闲 30s、总计 180s；取消上游并丢弃迟到调用，不并发重试。首事件时间包含建立连接，因为 Pi 接口未暴露独立 DNS/TLS 时刻。超时转人工接管，部分任务结果保留。
- 观察决策每段最多 32 次；本地 fixture 连续 4 次不变等待/滚动或 12 次被动动作接管。ChatGPT 等待间隔 2s，最多 15 次不变等待或 30 次无新证据的被动动作；滚动仍为 4 次。新聊天 URL 变化导致采集失效时最多读三次，只重读、不重发；持续不稳定转人工。明确继续增加 32 次观察额度，但不重置费用额度。
- 前端从持久 Progress 显示逐轮发送和回复状态，刷新不清空。原生标签上限改为每个对话 12 个，历史对话不再耗尽整个桌面的 12 个名额。当前没有实现后台工作区内存回收；大量活页面仍会消耗内存。

验收入口：`pnpm test:runtime`、`pnpm test:desktop`、`pnpm test:ui`。本地接收端独立核对实际 POST 和完整回复；模拟回归不等于自主模型能力。统一矩阵见 [测试说明](testing.md)。

### R5 模型费用与启用边界

- `agent/pi/workbench-meter.ts` 通过端口执行预留 → 持久派发 → provider → 终态用量落盘 → 暴露终态工具调用。账本写入失败不能继续执行模型提出的动作。Pi 仍是唯一执行循环；agent 不导入数据库或浏览器。
- `runtime/application/billing.ts` 管事务、幂等、epoch 和预算；`domain/cost.ts` 用整数微货币单位计算输入、输出、缓存读取/写入，逐请求保存提供商、模型、单价版本、币种、预留、实测用量和时间。价格来自受信配置快照，不使用 SDK 内置美元价格猜测百炼费用。
- 预留采用请求 UTF-8 字节数加协议余量和最多 4096 输出 token，只用于保守估算。终态有效 usage 按配置单价结算，预算不足在调用前接管。超时、流中断、无用量以及旧执行器失联均保留未知额度；全零占位不是免费证据。停止后仍可接收同一调用的迟到用量，不重复收费，也不被迟到超时降级。供应商实际报告超出预留时保留真实报告并阻止后续调用，不把预估说成绝对费用保证。
- 新 `budgets` / `modelCalls` 表从 workbench schema 4 升到 5；不触碰旧运行时 schema、Profile 或 Cookie。费用只读投影随 Run 展示，UI 默认折叠，刷新可恢复。旧任务无账本时不伪造历史费用。
- R6 增加显式预算追加 API：`POST /runs/:id/budget`，提供 commandId、expectedVersion、additionalMicros、additionalRequests；币种沿用原预算。只接受静止的 suspended Run，幂等追加并保存事件，不清空费用或自动恢复；UI 追加入口尚未实现。初始化基数不可由 worker 重配置，授权追加另行累计。
- 模拟 worker 使用 `TEST` 合成单价，每 Run 1 TEST。R6 真实 worker 使用原生 SSE/tool calling；当前自定义提供商没有已核实单价，采用明确标为 `TOKENS` 的用量预算（一 Token 一个额度单位），金额待核实。请求次数和用量在落盘派发前限制，不使用 SDK 的零价格冒充免费。
- `PBA_WORKBENCH_CHATGPT_ENABLED=true` 仅开放 ChatGPT DOM 适配与浏览器域名；默认关闭，不切换模型。`PBA_WORKBENCH_CHATGPT_CHAT_AUTHORIZED=true` 才授权普通聊天按 L1 策略发送，否则需逐动作确认；不授权删除、分享或安全设置。登录/静态资源的精确来源列在 gateway 装配中；R6 已验证本次 Google 登录链路，网站变更仍需再次核实，不放开任意来源。
- 首次发送之后若进程在草稿线程与 `/c/id` 关联落盘前崩溃，无法证明连续性时保守接管，绝不猜测关联后重发。登录验证码仍由用户在官方页面完成，未实现绕过或后台导出凭据。

## R6 清理与启动恢复

只保留 workbench 生产入口和 conversationRun workflow。旧任务页面、历史入口、旧导出、旧测试命令及旧代理式执行路径已移除。桌面桥接仅接受工作区协议和受隔离的网关 owner；claim 必须对应已恢复的实例和 Profile，不能另建旧式临时任务页。网页网络由 Chromium 在工作区 origin 白名单内执行，保留原生流式响应和 Cookie 语义。

工作台定期刷新健康信息、身份与对话列表；首次失败后退避重试，单次请求有超时，卸载取消。离线时保留身份选择与列表，禁用新建身份/对话；恢复后不会替换用户选择。接口请求的版本保护防止慢列表响应覆盖更新结果。连接状态与操作错误分开显示。

未使用的旧执行源码和说明在本机 `.data/r6-cleanup-backup` 保存一份，生产与测试都不加载该目录。没有删除用户数据库、Cookie 或 Profile，没有导入旧检查点。新测试入口仅使用当前生产模块；原生 UI 测试创建自己的完整模拟桌面，不连接日常运行窗口。

## R6 当前验收

默认入口为 `/`，仅渲染 WorkbenchApp；Vite 移除旧 `/api` 转发，桌面和应用 start/dev 脚本均指向 workbench。默认数据队列 `wb_desktop` 与模拟演示的 `wb_local` 分开；旧本地 Profile 不清理、不导入旧检查点。

真实模型为本地配置的百炼兼容端点 `qwen4-max`，已通过自然语言打开 example.com、读取说明、完成后保留网页，以及同一 Conversation 继续打开 ChatGPT。人工登录后跨桌面重启保留 Profile；最终同一 ChatGPT 网页三问各实际发送一次并收到完整稳定回复，当前 Run 完成、网页保留。适配器已核实真实新版无固定 ID 的 composer、中文发送及 search-unit 消息结构。

前期联调累计 25 次请求、130736 Token，过程中包含人工登录、审批、修复和重启，不能算单次自主验收；证据 `.data/r6-final-real-evidence.json`。之后冻结测试暴露首次加载误接管（2 次请求 / 20134 Token），已补明确加载状态与有期限的只读等待。

修复后新一轮冻结验收通过：一条自然语言需求、一个 Run，约 95 秒连续完成三个不同问题，每问发送一次并收到完整稳定回复，最终 completed。期间代码哈希与服务 PID 均不变，零人工介入、零审批、零滚动，保留当前页。前提是已登录 Profile 和明确的普通聊天 L1 站点授权；不涉及账号操作或安全绕过。本次 15 次请求 / 65468 Token，未知为 0，金额待核实，未超 20 次 / 100000 Token 上限。完整证据 `.data/r6-readiness-accept-verification.json`。浏览范围仍按配置的 HTTPS origin 策略限制，旧源码清理已完成；本轮只做本地回归，其他网站能力尚未验收。

## 文档入口

- [技术架构](technical-architecture.md)：当前设计与发布边界。
- [开发计划](development-plan.md)：R0–R6 交付与验收范围。
- [测试说明](testing.md)：统一命令、环境、报告与复现。
- [运行排查](runbooks/README.md)：启动与故障处置。
- Figma/PRD 保留为早期产品与视觉资料，不能覆盖当前持续对话、控制权及恢复规则。
