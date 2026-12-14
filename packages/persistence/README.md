# Persistence

`@pba/persistence/workbench` 实现 RuntimeStore 端口，负责 PostgreSQL 事务、记录校验和 workbench schema 迁移。状态转换、权限、预算及恢复决定属于 runtime/application，存储层不执行模型或浏览器动作。

仅使用 `wb_` 前缀 schema；不会加载旧采集表或解释旧检查点，不删除用户旧数据。Cookie 与 Profile 不写入业务表。回归通过 `pnpm test:runtime` 和 `pnpm test:recovery`，详见 [测试入口](../../docs/testing.md)。
