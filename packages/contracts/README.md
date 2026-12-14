# Contracts

`@pba/contracts/workbench` 定义当前产品实体、命令、动作和费用契约。`@pba/contracts/observation` 定义浏览器采集快照与目标引用校验，不包含旧任务生命周期协议。

契约解析不是授权。状态转换、归属与执行代次检查在 runtime 的事务用例中完成。`pnpm test:unit` 和 `pnpm test:runtime` 验证边界；见 [架构](../../docs/technical-architecture.md)。
