# 本地链路追踪

轻量结构化 JSONL 诊断，不替代业务账本，不自动重试动作。默认开启，无新增外部服务。

## 使用

重启工作台后生成新追踪；不会补齐历史执行。默认位置：`.data/workbench-desktop/diagnostics`。启动器使用当前桌面数据目录下的 `diagnostics`。

```sh
# 先看业务结果、异常信号、阶段耗时和模型/观察指标
pnpm diagnose --run <runId> --summary
# 看跨进程父子 Span（按时间列出，缩进表示父子层级）
pnpm diagnose --run <runId> --tree
# 深入错误或耗时阶段
pnpm diagnose --run <runId> --errors
pnpm diagnose --run <runId> --slow 500
pnpm diagnose --trace <traceId> --json
# 排查原生页面崩溃/重连等没有 Run 的生命周期事件
pnpm diagnose --session <browserSessionId> --summary
pnpm diagnose --dir /absolute/path/diagnostics --run <runId>
```

工作台显示当前 **Run ID**；消息 API 响应 `{ id }` 也是 Run ID。HTTP 响应头包含 `x-pba-trace-id`，界面 HTTP 错误也显示该标识。没有收到响应的网络错误可能没有 Trace ID。

`--errors` / `--slow` 过滤事件和树的显示，不裁剪统计、业务结果或未闭合检查。`--json` 包含事件、Span 层级、阶段耗时、指标、异常信号、最新可见 Run 状态，以及 `quality` 质量摘要和 `integrity` 完整度检查。

配置通过进程环境传入（CLI **不自动加载 `.env`**）：

- `PBA_TRACE_ENABLED=false`：关闭日志写入；仍可生成关联标识。
- `PBA_TRACE_DIR`：覆盖输出目录，也用于 CLI。
- `PBA_DESKTOP_DATA_DIR`：未指定 Trace 目录时的数据根目录。
- `PBA_TRACE_DB_QUERIES=true`：额外记录按固定表名分类的 get/list/put Span。默认只记录事务、连接池等待、锁、提交/回滚和安全状态摘要，以控制频繁轮询产生的日志量。**不记录 SQL 文本、参数或返回数据。**

## 覆盖链路

```text
消息 API → 数据库事务 / Outbox → workflow.schedule
  → Temporal（仅携带关联标识）→ activity.execute / run.attempt
    → 页面观察 / 上下文准备
    → 模型预留 → 派发 → provider 流 → 用量结算
    → Agent 工具 → Gateway 排队 / 权限 / 目标检查
      → Electron bridge / CDP 页面
      → DOM 观察 / 输入 / 证据验证 → 动作结算
    → 检查点 → Run 状态提交
```

| 边界     | 记录内容                                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------- |
| API      | 路由模板、响应码、耗时、异常、超时/断连；消息响应关联 Run                                                  |
| 持久调度 | Outbox 保存可选 Trace 来源；调度失败保留 Outbox；重试保留独立 Span                                         |
| Worker   | Activity 尝试号、Run/epoch/session、恢复标识、网关调用、检查点、退出与最终状态                             |
| 模型     | reserve/dispatch/settle/cancel、请求/流耗时、首事件、首次输出、超时类型、Token 计数、未知用量              |
| Agent    | 上下文字符数、可见元素数、截断标记；工具名称、开始/完成/等待/失败；不记录工具参数或返回正文                |
| Gateway  | 串行队列等待、观察/目标检查、权限决策、派发门、实际输入、结果结算、未知结果、恢复错误                      |
| 页面     | readiness/capture、目标 resolve/validate、trial、导航/click/fill、搜索提交验证、聊天发送验证、进度证据计数 |
| 数据库   | transaction/connect/lock/commit/rollback；可选按表分类的读写；白名单 SQLSTATE/网络错误码                   |
| Electron | 已认证网关请求的同链路 Span、IPC 浏览器命令、页面加载失败/崩溃、网关心跳丢失                               |

API 不信任外部传入的父 Trace；Worker → Gateway → Electron 的内部 HTTP 传播 trace/span 和受校验的关联标识。Outbox 来源通过 Temporal 参数传递，包括 continue-as-new；**Workflow 内没有日志 I/O、时钟或随机数调用**。旧 Outbox/旧 Workflow 缺少来源时仍可运行，后续新 Trace 用 Run ID 关联。继续、审批、用户追加消息可能产生多个 Trace，按 Run 查询可聚合。

标识包含 trace/span/parent、Run、epoch、Activity attempt、session、action、modelCall、observation/document。外部实体标识仅接纳 UUID；任意格式工具调用 ID 使用截断 SHA-256 指纹关联，不保存原始值。指纹不是加密，也不能作为授权依据。

Electron 的 IPC 和页面生命周期事件不一定拥有 Run 上下文，必要时按 session 查询。Web 不采集正文或前端行为日志，仅提供诊断标识。所有浏览器执行仍在 browser-worker 网关后。

## 如何判断问题

1. **先看 `RUN`**：优先使用 `run.result` 和已看到成功 `db.commit` 的状态摘要。仅 staged 写入不算提交，回滚不会被报告为任务完成。这是日志中最新可见状态，不是实时数据库查询。
2. **看 `SIGNAL` 和 `--errors`**：区分权限/输入等待、动作 unknown、模型用量 unknown、技术异常。异常信号是线索，最早日志不是已证明的根因。错误计数是事件数，同一异常可在多层记录。
3. **看耗时和指标**：模型慢、串行排队、数据库锁、页面 readiness/capture、输入和验证都可单独查看。阶段耗时包含子阶段，可能重叠，**不能相加当成总耗时或关键路径**。p95 来自保留的已闭合 Span；少量样本仅供参考。
4. **回到业务账本核实**：HTTP 200、Span `ok` 只表示正常返回，不表示任务成功；页面输入完成也不等于下游业务成功。

### Run 质量摘要和故障线索

`--summary` 现在直接显示：

- **QUALITY**：Run 结果/等待原因、provider 流尝试次数、Activity 尝试次数、派发 Span 数、收到回执的动作数和各动作最新结果、上下文截断次数。
- **PROGRESS**：最近一次进度快照中的已验证聊天轮次、无变化计数，以及保留日志中观察到的最大无变化计数。快照不累加；缺少证据显示 unknown，而不是编造“有效推进 0 次”。这些计数不是对任意任务的正确性评分。
- **HINT**：业务等待、未知动作结果、动作失败、进度告警、上下文截断、模型超时/目标失效/数据库锁等候选问题，附建议检查方向及 trace/span 证据。已完成 Run 的线索属于历史观察，不代表仍被阻塞。
- **LAST OBSERVED OK**：最近可见的正常返回阶段，可能只是清理/状态提交；不是任务成功，也不是已经证明的“故障前最后成功步骤”。

计数口径：开始/结束按 Span 去重，重复回执按 actionId 取最新结果；缺少 actionId 的旧记录按 trace/span 区分，精度较低。派发 Span 次数不等于实际物理输入次数；receipt 的 succeeded 不等于业务目标完成。历史 unknown 后出现明确回执时，摘要采用最新结果，但原始信号仍可查看。

沿父子链遇到相同错误码或无错误码的外层异常时，优先展示内层候选位置，减少传播噪声；不同分支不会仅因错误码相同就合并。非 Span 的执行失败也会保留。**HINT 是有证据的排查建议，不是已证明的根因，更不会触发自动重试。** 跨进程时钟偏差、缺失日志或已恢复故障都可能影响判断。

### 搜索证据、请求预算与后台确认

- 搜索提交仍然只派发一次，随后最多两段只读验证。失败时记录 `search.verification`：固定 `reason`、页面可读性、origin/path/query/field 匹配布尔值、结果节点/可见节点数量、请求/失败数量、最后一个匹配响应的状态码，以及导航/弹窗计数。**不保存查询词、URL、标题或页面内容。** `search_results_missing` / `search_results_hidden` 只说明受支持选择器没有得到可用证据；`search_evidence_unconfirmed` 也可能是结果未更新、内容无效或不稳定，不能据此认定站点故障、点击未发送或任务成功。遇可见挑战仍停止，不绕过。
- `agent.budget.observed` 记录从持久账本读取的剩余请求次数；它包含即将发出的这一请求，并计入已显式增加的额度。最后一次请求只开放完成/澄清/接管工具；忽略该限制的浏览器动作在派发前阻断。没有额度时本地挂起说明，不再调用模型。**这只预留请求次数，不保证剩余 Token/金额能支付最后一次调用，也不降低完成证据标准。**
- `model.admission.rejected` 记录**本地账本事务中**的拒绝快照：输入/输出预留估算、所需额度、限额、可用/已结算/已预留/未知占用、已用与剩余请求次数。固定分类为 `budget_overrun`、`request_limit`、`token_limit`、`cost_limit`，按此前顺序选择主分类；同时保留请求上限、预留不足、超支布尔值，所以主分类不排除另一限制同时触发。未知占用单列，不推断供应商真实扣费，也不会释放未知占用以绕过拒绝。该事件在事务失败返回后写入，**不是新增预留已提交的证明**；被拒尝试有独立 modelCallId，但不会新增账本请求或发往 provider。原 `model_budget_exhausted` 业务错误码保持兼容。
- `model.context.prepared` 与上述拒绝共用 reserve Span/modelCallId，记录 Pi canonical provider context 的 UTF-8 JSON 总字节数、各角色消息序列化字节数和消息/工作区快照数量，不记录正文。角色字节之和不包含外层对象、数组和分隔符；system 字节包含工具声明。`estimatedInputTokens = bytes + 2048` 仍是保守准入估算，不是 tokenizer 结果、实际网络包大小或供应商用量；输出上限另算。旧 `context.prepared.characters` 是规范化前上下文的字符数，**不能与新 bytes 等同**。
- `--summary` 新增 **BUDGET REFUSAL** 与 **PROVIDER CONTEXT**；JSON `quality` 提供 `lastBudgetRefusal`、`lastProviderContext` 和拒绝事件数。缺失字段为 null，最新拒绝是历史观察，不自动断言仍被阻塞。即使请求次数尚余，Token/金额预留仍可能被拒。新数据仅在重新执行后产生，不补录历史报价。
- 非聊天页的工具可用性提示使用 Pi 命名 section 替换此前生成的提示，防止每轮追加同一句话；不会删除用户约束或持久动作证据。进入聊天页时清除该提示。工具/页面历史的既有边界、输入安全估算和成功验证不变。
- `agent.tool.blocked` 区分 `multiple_tools` 和 `final_request_reserved`；一次违规回复可能包含多个阻断事件，不等于浏览器动作次数。JSON `quality` 增加 `toolBlockEvents` 和 `remainingRequestsLastObserved`（缺失为 null）。
- 未知结果隔离时在同一事务内写入一次用户说明；重复确认不重复发气泡。后台 `control.reconcile` 在有待处理控制/核对确认时建立追踪上下文，使 `interrupting → suspended/stopped` 等已提交状态可按 Run 查到；空轮询不建立追踪。后台确认可以是独立 Trace，不伪造它与原请求的父子关系。

### 模型错误边界

`packages/agent/src/pi/model-errors.ts` 统一安全错误词表、终态消息和用户提示：

- `provider.ts` 只适配传输：在 SDK 归一化错误之前，从 fetch 记录 HTTP 状态或有限的结构化网络错误码，不读取/克隆响应正文或保存请求、响应头。SDK 的 `onResponse` 可能不覆盖非 2xx，因此不依赖它判断拒绝原因。
- `workbench-stream.ts` 负责首事件/空闲/总时限、取消和迟到事件隔离；错误终态不传播供应商原文、部分工具参数或合成用量。
- `workbench-meter.ts` 负责准入、派发及持久回执屏障。供应商/流失败仍结算为 `usage=null`、`provider_interrupted`；这是**用量不确定性**，不是预算拒绝。回执持久化失败另用 `model_stream_receipt_failed`，不把它误归为鉴权或网络错误。
- `workbench.ts` 只用已识别的安全码生成挂起说明，不再把任意 `model_stream_*` 字符串拼进用户提示；不自动重试、不追加预算，不撤销此前已经完成的浏览器操作。

`model.provider` 终态属性增加 `providerCategory`、可选 `responseStatus` / `networkCode`。共享日志层再次按白名单过滤。用户提示使用 `model_stream_provider_error:<category>`，日志 `errorCode` 保留公共前缀 `model_stream_provider_error`；具体分类看属性。

| 证据                          | 固定分类                                                      | 限制                                              |
| ----------------------------- | ------------------------------------------------------------- | ------------------------------------------------- |
| HTTP 401 / 403                | `authentication` / `permission`                               | 不直接推出余额不足                                |
| HTTP 400、422 / 404 / 413     | `invalid_request` / `endpoint_or_model` / `request_too_large` | 不猜具体参数、模型权限或上下文上限                |
| HTTP 429                      | `rate_or_quota`                                               | 无法仅凭状态区分限流和配额/余额                   |
| HTTP 408、504 / 其他 5xx      | `timeout` / `unavailable`                                     | 不证明供应商未处理请求                            |
| 白名单网络码 / 结构化超时类型 | `network` / `timeout`                                         | 不保存主机、URL或错误正文                         |
| 其他非成功 HTTP / 证据不足    | `http_error` / `unknown`                                      | HTTP 200 后流出错仍可能是 unknown，不等于请求成功 |

首事件/空闲/总超时继续使用 `model_timeout:first_event|idle|total`，取消使用 `model_cancelled`；不完整流和内部流错误分别为 `model_stream_incomplete`、`model_stream_error`。没有可靠终态用量时继续占用预留，**HTTP 错误、取消或全零占位都不是免费证据**。本地 `model_budget_exhausted` 保持独立，不被归为供应商限流/配额。

新分类仅对加载新代码后的请求生效，无法回填旧 `provider_error` 的原因；健康端点成功也不证明真实模型可用。使用 `--errors` 或 `--json` 查看安全分类，不要为取证反复重发付费请求。

### 数据库连接失效

事务借出的连接失效时，`db.connection.lost` 使用本次事务捕获的上下文记录安全错误码（包括 `25P03` 事务内空闲超时），而不是沿用底层 socket 可能保留的旧上下文。没有事务追踪上下文时使用独立 Trace，不推测所属 Run。`db.pool` 仍描述连接池中空闲连接的错误。

连接错误不会变成未处理的进程异常；事务及初始化共用连接保护，丢弃坏连接或回滚失败的连接，并保留原操作错误。**不重试、不重放事务，也不通过提前返回让原回调在后台继续执行。** 已开始的回调仍须退出后才能结算失败；其外部副作用不能被数据库回滚撤销。COMMIT 回执丢失仍不能确认提交结果，不能因为看到断连或尝试回滚就推断“没有执行”。网关持有的进程级所有权连接不同：丢失锁仍立即退出，禁止失去所有权后继续浏览器执行。

### 追踪完整度

`INTEGRITY` 区分 `no_data`、`gaps_detected`、`no_observed_gaps`，检查未结束 Span、只有结束没有开始、缺失父节点、父链循环、损坏行、不可读文件、扫描期间文件变化和报告限额。

写入失败仍只警告一次；同一进程后续成功写入时，新增独立的 `diagnostics.recovered` 通知和累计 `writeFailures`。通知不关联下一次成功写入的 Run，避免误归因；计数是写入异常次数，不是已证明的丢失事件数。进程退出前一直不能写入时，无法补报；关闭日志也不会留下记录。

**`no_observed_gaps` 不是“日志一定完整”。** 未埋点边界、完全丢失的尾部或整段历史被清理可能无法识别。损坏/变化文件和恢复通知基于扫描目录，不限定在查询 Run；恢复通知描述进程累计故障，甚至可能来自该进程之前使用的其他目录。不要把它当作所选任务的故障原因。详细字段见 JSON 的 `integrity.reasons`。

模型时间定义：

- `model.request`：派发落盘后至用量结算完成，包含本地处理和结算开销。
- `model.provider`：调用流函数至终态/超时/取消；不是供应商服务端纯计算时间。
- `firstEventMs`：SDK 首个事件，可能只是连接/流开始。
- `firstOutputMs`：SDK 首个 text/thinking/tool-call delta；不是网络层首字节，也不保证是首个用户可见文字 Token。没有 delta 的响应不生成此指标。

`started` 没有终态可能是仍在运行、进程退出、日志轮转或写入丢失。**不能据此认定动作没有发生，不能自动重放**。取消没有可靠 usage 时仍保留未知用量语义，不把取消视作免费调用。

## 隐私、存储和限制

不保存请求/响应正文、提示词、页面正文、截图、URL、查询参数、Authorization、Cookie、Profile 路径或数据库参数。错误消息不原样保存，仅记录白名单码、类型与最多 8 个文件名/行号。数值指标必须有限且非负，字符串属性只接受固定词表。

每个 service + 进程实例独立文件，新目录 0700、新文件 0600；8 MiB 轮转保留一个旧段。小型同步追加避免无界写队列；写失败警告一次，不改变业务返回值。**磁盘阻塞仍可能增加延迟**，这不是高吞吐远程可观测平台。Electron 使用同一原生 ESM sink，不依赖 Electron 运行时加载 TypeScript。

### 历史日志保留策略

新增显式目录维护命令，默认策略为 **7 天 / 256 MiB**，先按过期时间、再按容量从旧到新选择文件：

```sh
# 默认只预览，绝不删除
pnpm diagnose --prune
pnpm diagnose --dir /absolute/path/diagnostics --prune --max-age-days 14 --max-mib 512 --json
# 确认计划后显式执行；会永久删除符合条件的历史日志
pnpm diagnose --prune --apply
```

清理仅处理符合 sink 命名规则的普通文件；保护仍存活进程的文件、最近 5 分钟写入的文件、符号链接和未知文件。删除前再次检查文件身份/大小/修改时间和进程存活状态；无法确认时跳过。PID 重用会保守地保留文件。不要对不可信共享目录执行维护；检查和 unlink 之间仍存在短暂竞态窗口。

**容量是尽力达到的目标，不是硬配额**：未知文件不计入受管容量，受保护文件可能使目标无法满足；报告会显示 `capacitySatisfied=false`；扫描不可读或删除前发现变化时为 `null`（无法确认）。容量字段基于扫描快照估算，不是实时目录大小。清理不会删除业务数据库或 Profile，也不是备份。`--prune` 禁止与 Run/Trace/Session 筛选混用，避免误以为只删除某个任务。

为避免在业务请求中扫描/删除目录，**没有后台自动清理**。需要手动执行或由本地定时任务显式调用 `--prune --apply`。高频轮询或开启细粒度 DB tracing 会加快轮转；不要提交或上传原始诊断目录。

CLI 两遍流式扫描，统计损坏行和扫描时不可读/被删除的文件，并跳过符号链接及非普通文件；最多保留最后扫描的 10000 条显示事件、各 50000 个 Span/状态/质量事件条目、1000 条异常信号。达到限额会提示，统计与细节可能不完整；优先按 Run/Trace 缩小范围。第一遍索引和扫描时间仍随目录增长。活动日志不是原子快照，严格复盘应在运行静止后进行。

跨进程时间排序仅作参考，因果关系以 parentSpanId 为准；轮转或旧版本记录可能缺失父节点。原始错误正文、DOM/截图快照、供应商网络/DNS/TLS 阶段、Temporal 服务端内部等待不在覆盖范围内，不能仅凭 Trace 证明模型决策正确。

## 验证

```sh
node --test packages/diagnostics/src/diagnostics.test.ts packages/diagnostics/src/chain.test.ts packages/diagnostics/src/report.test.mjs packages/diagnostics/src/insights.test.mjs packages/diagnostics/src/retention.test.mjs
node --test packages/agent/src/pi/provider.test.ts packages/agent/src/pi/workbench-stream.test.ts packages/agent/src/pi/workbench-meter.test.ts packages/agent/src/pi/workbench-closeout.test.ts
# 需本地 PostgreSQL、Temporal 和 Chromium；强制 mock，无付费调用
PBA_ALLOW_MODEL_CALLS=false PBA_MODEL_MODE=mock PBA_EXECUTION_MODE=mock node --env-file=.env --test tests/workbench-diagnostics.test.ts
pnpm check
```

单测覆盖并发隔离、脱敏、关闭/损坏 sink 与恢复计数、Outbox 调度与失败、重试/旧记录、原生 HTTP、流计时/超时、提交/回滚归因、质量计数/错误传播、完整度和保留策略的预览/保护/删除。清理测试只操作独立临时目录。集成测试启动独立 API/Gateway/Worker，使用真实本地 PostgreSQL/Temporal/Chromium 与 mock 模型，验证整条链的 Trace、父节点和任务结果。不会操作日常 schema 或 Profile。
