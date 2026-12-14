# Policy

`@pba/policy/workbench` 是纯 L0–L3 分类规则。网关传入真实 DOM 事实和显式网站授权；模型不能选择风险等级。审批绑定与恢复由 runtime/application/permissions 管理。

`pnpm test:unit` 检查分类；`pnpm test:runtime` 检查批准后原动作恢复、授权失效、拒绝及未知结果核实。正式网络出口隔离仍属于发布前要求，当前工作区使用显式 origin 白名单。
