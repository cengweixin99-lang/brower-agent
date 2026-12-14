# Agent

`src/pi/workbench.ts` 是唯一 Pi Agent Core 执行循环。它通过注入端口执行工具，持久化检查点和原工具结果；审批恢复不会让模型重新选择动作。

`src/pi/model.ts` 定义模型端口，`testing.ts` 提供本地 faux provider，`provider.ts` 装配真实 SSE 传输。上下文裁剪、流时限和计费预留分别位于 `workbench-context`、`workbench-stream`、`workbench-meter`。本包不导入 Playwright、数据库或 Temporal。

`pnpm test:unit` 验证 Pi 适配；`pnpm test:runtime` 验证通过浏览器网关的完整流程。配置检查 `pnpm model:check` 不调用提供商。详见 [架构](../../docs/architecture.md) 和 [测试入口](../../docs/testing.md)。
