# Local websites

`workbench.ts` 提供会话隔离、模拟登录、草稿与权限场景；`chat.ts` 提供带真实 POST 接收计数的聊天站点；`chatgpt.ts` 提供动态输入框、加载、登录、回复错误、线程切换及流式完成场景。

fixture 只监听 loopback，测试使用独立 Profile/schema/queue。期望值由测试和接收端验证，不把模型声明当完成证据。`pnpm test:local` 覆盖这些站点；命令与报告见 [测试说明](../../../docs/testing.md)。
