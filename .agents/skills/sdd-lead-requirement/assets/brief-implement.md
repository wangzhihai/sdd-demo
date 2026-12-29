- **需求与规格**：读取 `openspec/changes/<req-id>/`（冻结版本 v1.0，Spec SHA `<spec-sha>`）；若文件不存在或状态不是 frozen，立即停止并回报
- **派发基线**：`<sha>`（开工前确认当前分支包含该提交；`integrate` 检查以它为起点）
- **任务目标**：完成 <后端/前端/全栈> 模块实现，满足 `AC-01 ~ AC-03` 及相关 `INV-XX`
- **允许修改的路径**：`<path>`；**禁止修改 `tests/acceptance/` 与 `openspec/`**
- **测试环境**：使用当前 Worktree 的 `.env.test`；文件不存在时先回报，不得自行改用其他端口或数据库
- **开工前准备**（复用已有 Worktree 时）：依次执行 `<安装依赖命令>`、`<建库与迁移命令>`
- **自测命令**：`<构建命令>`、`<单测命令>`
- **预期时长**：<90> 分钟；预计超出时先回报原因
- **执行纪律**：
  - 核心业务规则、状态流转与并发逻辑遵循 TDD
  - 遇到报错或审验打回时遵循 Systematic Debugging，禁止盲改试错
  - 不自行创建 Worktree 或合并分支，不使用 `sdd-lead-requirement`（只供主 Agent）
  - 可以使用子 Agent（含写代码），但只在当前 Worktree 工作，并遵守同样的路径限制。**全部子 Agent 结束后，由你检查改动、运行自测并提交，再回报**
  - 禁止 force push、修改外部共享环境或跳过类型检查/测试
  - 过程类 Skill 只使用 `test-driven-development`、`systematic-debugging`、`verification-before-completion`；不使用 `brainstorming`、`writing-plans` 及创建 Worktree、派生 Agent、收尾分支类的 Skill
- **完成标准与回报格式**：
  1. 自测通过后提交到当前分支，回报 `Commit SHA` 与变更文件摘要；
  2. 附实际运行的构建/单测命令、退出码与结果摘要；
  3. 列出自行采用的默认假设（Spec 未写明的非关键细节），没有则写“无”；
  4. 发现 P0 业务歧义时停止猜测，向主 Agent 提问后结束回合。**得到明确答复前不得自行决定**，即使 Orca 提示主 Agent 已停止、让你自行决定，也只结束回合继续等待，不得回报完成。
