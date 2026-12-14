# 浏览器 Agent 开发计划

更新：2026-11-18。当前采用 [技术架构](technical-architecture.md)，实现入口见 [架构索引](architecture.md)。不兼容旧运行协议，不并行维护旧采集产品。

| 阶段          | 已交付范围                                                            | 验证入口                                 |
| ------------- | --------------------------------------------------------------------- | ---------------------------------------- |
| R0 状态与契约 | Conversation、Run、Profile、BrowserSession、控制权、事务及命令幂等    | test:unit、test:runtime                  |
| R1 持续会话   | 每个对话独立网页，Profile 共享登录，结束后保留网页并继续接收需求      | test:runtime、test:desktop、test:ui      |
| R2 控制交接   | 追加消息打断、暂停继续、停止、人工接管，旧 epoch 拒绝动作             | test:runtime、test:ui                    |
| R3 权限       | L0–L3、原动作批准恢复、未知结果核实，禁止自动重发                     | test:runtime、test:ui                    |
| R4 恢复       | worker/API/gateway/renderer/Electron 故障恢复，登录保留、DOM 丢失提示 | test:recovery                            |
| R5 感知和完成 | 动态页面就绪等待、逐轮发送与回复证据、无进展接管、流式时限及费用账本  | test:browser、test:runtime、test:desktop |
| R6 统一交互   | 单一桌面入口、旧路径清理、启动身份自动恢复、统一文档和回归命令        | test:local、check                        |

上述范围已接入代码；测试运行结果由 `.data/evals/latest.json` 记录，缺失或未完成的套件不能算通过。R6 本轮只进行本地验证，不追加真实模型调用。此前真实验收证据与本轮模拟回归分开记录。

## R6 本轮收尾

- 删除旧采集 API、旧 JSON 决策循环、旧 Pi runtime、旧 Temporal workflow、历史任务页和旧导出。复用的页面观察校验、PiModel 端口与配置检查分别独立到当前模块。
- 桌面删除旧 release/reset/retain/control/network 路由和旧临时任务页创建逻辑；claim 必须绑定当前工作区、Profile 和原生实例。
- 删除旧代理式网络执行与对应旧路径测试，当前工作区直接验证原生流式读取、Cookie、取消和 origin 限制。
- 身份/对话/健康信息自动重连，短暂断线保留已选身份；加载失败期间不创建替代 Profile。
- `pnpm test` / `pnpm test:local` 统一六组本地回归；付费调用强制关闭，桌面 UI 测试创建临时 Profile、端口和数据库 schema。
- 旧本地数据与登录资料不删除。未提交旧源码另存 `.data/r6-cleanup-backup`，不会被运行时或测试加载。

## 已有真实能力证据

2026-11-18，修复初始页面就绪等待后，Qwen 从一条自然语言需求在一个 Run 内完成 ChatGPT 三轮实际问答。每轮有唯一发送和完整稳定回复；期间无改代码、重启或人工操作。前提是已经登录的 Profile，以及明确的普通聊天 L1 授权。

本次冻结验收使用 15 次模型请求、65468 Token，未知用量为 0，约 95 秒；金额仍待供应商单价核实。证据为本机 `.data/r6-readiness-accept-verification.json`。此前包含修复和人工操作的开发联调不计入这次自主验收。

## 后续工作

- 对明确支持的更多站点和任务建立独立能力样本；当前三轮聊天成功不代表任意网页任务可靠。
- 补预算追加的产品界面（已有幂等 API）、对话归档/清理、后台工作区资源回收。
- 生产发布前补身份认证、租户与网络出口隔离、Profile 保护、签名安装包、升级、备份恢复和负载验证。

本地回归的前置条件、分组命令和失败日志见 [测试说明](testing.md)。本轮没有 Git 提交。
