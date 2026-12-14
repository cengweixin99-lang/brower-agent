# 工作台实时输出

工作台通过 SSE 显示模型的实时公开文本，以及 `finish_task` 工具参数中逐步生成的 `summary`。这是生成过程预览，不是新的执行循环，也不是最终成功证据。不展示 reasoning/thinking 块或其他工具参数。

## 链路

`agent/pi/workbench.ts` → 注入的 preview 回调 → worker 的合并发布器 → API 内部鉴权入口 → 当前对话 SSE → `StreamingReply`。

- `POST /internal/preview`：仅持有内部 gateway token 的 worker 可调用；Runtime 重新核验 runId、epoch 和运行状态。
- `GET /conversations/:id/stream`：沿用本地 API 的 Origin 检查，验证对话存在及工作区归属；服务端发送 preview、reset 事件和心跳。
- 命令仍走原 HTTP 接口。状态、进度、最终回复仍由现有会话快照轮询读取，本次没有完成通用状态 SSE 化。
- 不引入 Vercel AI SDK 或第二个模型 provider；Pi 仍独占模型调用和工具执行。

## 展示与故障语义

- 每个公开文本块和报告块使用独立 messageId，事件包含 runId、epoch、sequence、kind、state 和完整部分文本快照。同一消息只能前缀扩展，重复、乱序和非前缀覆盖被忽略；新轮次不会覆盖旧气泡。
- 预览带有未确认完成标识。暂停、停止、接管、断线后保留已经显示的内容并改变标签。旧 epoch 只作为过程记录，不会被认为是当前生成。
- 完成快照中的正式报告与当前 epoch 最后一个报告草稿前缀匹配时，在相同 React key 的气泡中确认并补全，不另显示重复正式回复；不匹配时独立展示正式消息，不篡改原草稿。
- worker 每 100ms 按 messageId 合并，最多一个 HTTP 请求在途；收尾有最多两秒的发送排空期限，避免快速最终回复被丢弃。网络失败不影响任务执行。
- 每个预览块最多 12000 个 UTF-16 代码单元，正式消息沿用原有限制。不伪造逐字动画。
- 预览不写数据库、不写日志。API 在进程内保留最多 512 个消息快照，每条十分钟过期，重连后重放并由前端按身份和序号去重。断线不会清空当前界面文字。API 重启、过期或缓存淘汰后的中间文本不保证恢复，正式回复始终来自数据库。
- SSE 连接背压超过缓冲能力时断开，避免慢客户端无限积压；关闭服务时清理连接。
- 多实例 API 的跨节点广播、正式用户认证和持久事件重放不在本次范围。

## 验证

- `packages/agent/src/pi/workbench-context.test.ts`：真实 Pi 循环输出公开文本与最终报告预览，工具调用名称不泄漏到文本。
- `tests/workbench-streaming.test.ts`：真实 HTTP SSE、内部鉴权、逐次文本更新、旧 epoch 拒绝、预览不会写入正式消息或把 Run 标为完成。使用独立测试 schema，已注册到 runtime 组。
- `tests/workbench-preview.test.ts`：前缀扩展、多轮隔离、重复/乱序去重、暂停与断线保留、最终报告原位确认和快速收尾排空；已注册到 unit 组。
- `pnpm test:unit`（31 项）、定向 SSE 集成测试、`pnpm check` 和 Web Vite build。

尚未进行付费模型调用或本轮 Electron 视觉验收。
