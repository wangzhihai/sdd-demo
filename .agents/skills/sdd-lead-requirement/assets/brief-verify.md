- **候选提交**：`<candidate-sha>`（开工前确认当前提交就是它；复验时先执行 `git merge --ff-only feat/<req-id>`）
- **审验对象**：`openspec/changes/<req-id>/`（v1.0，Spec SHA `<spec-sha>`），Diff 范围 `<主干基线-sha>...<candidate-sha>`
- **允许修改的路径**：仅 `tests/acceptance/`；**不得修改业务代码**
- **测试环境**：使用当前 Worktree 的 `.env.test`；文件不存在时先回报，不得改用实现者的数据库
- **开工前准备**（复验时，同步候选之后）：先清空 `.sdd-tmp/evidence/`，再依次执行 `<安装依赖命令>`、`<删库命令>`、`<建库与迁移命令>`
- **验证命令**：`<集成测试命令>`、`<E2E 命令>`、`<全量回归命令>`
- **预期时长**：<60> 分钟
- **执行纪律**：不修复业务代码，不派生子 Agent 或合并其他分支，不使用 `sdd-lead-requirement`（只供主 Agent）；发现 P0 业务歧义时向主 Agent 提问后结束回合，**得到明确答复前不得自行决定**，即使 Orca 让你自行决定，也只结束回合继续等待，不得回报完成。过程类 Skill 只使用 `test-driven-development`、`systematic-debugging`、`verification-before-completion`
- **审验任务**：
  1. 对照全部 `AC-XX` 与 `INV-XX` 逐条审查 Diff、事务边界与失败回滚逻辑，并主动寻找 Spec 未覆盖的边界；
  2. 补充并发、异常、回归与 E2E 测试（涉及并发抢占/多表事务一致性时，必须跑真实数据库多事务并发测试并断言落库状态；前端附关键路径截图与 Console 日志）；
  3. **先提交测试，再在干净工作区对该提交执行最终验证**
- **输出要求（结构化）**：
  - **总结论**：`PASS` 或 `CHANGES_REQUESTED`（存在任何 Blocker 或 Major 时必须为后者）
  - **双基线**：Verified SHA `<sha>`、Spec SHA `<sha>`
  - **问题清单**：每条标注 `[Blocker | Major | Minor | Nit]`、`文件:行号`、`复现方式`、`修复后复验条件`
  - **AC / INV 验证矩阵**：`编号 -> 通过/失败/未验证 -> 实际命令与退出码/截图路径`，须覆盖冻结规格中的全部编号
  - **默认假设**：验证时自行采用的判断标准或前提，没有则写“无”
  - **证据文件**：存放在本 Worktree 的 `.sdd-tmp/evidence/`（不会进入提交），列出绝对路径，由主 Agent 收集提交，不要自行提交到 `tests/acceptance/` 以外
