# Browser

`@pba/browser/workbench` 提供 WorkspacePage 和浏览器适配；生产执行只由 browser-worker 网关调用。`observations.ts` 管理有界页面感知与目标引用，`chat-page.ts` / `chatgpt-page.ts` 管理逐轮发送和回复证据，pointer/scroll 提供页面交互原语。

每个对话拥有独立页面；Profile 由网关/桌面管理。结束 Run 不关闭网页。动态页面支持 JavaScript，网络在工作区 origin 白名单内由 Chromium 处理，不经过旧响应缓冲代理。

`pnpm test:browser` 验证感知和原语；`pnpm test:runtime` / `pnpm test:desktop` 验证当前网关集成。详见 [实现索引](../../docs/architecture.md)。
