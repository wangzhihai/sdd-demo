# AGENTS.md

优惠券服务示例，Node + PostgreSQL。接口见 `README.md`。

## SDD 工作流

- 负责整个需求的主 Agent：处理新需求或继续 `REQ-XXX` 时，使用 `sdd-lead-requirement` Skill。
- 收到 Brief 的实现或审验 Worker：只按 Brief 执行，**不使用**该 Skill。
- 不改变业务规则、接口契约、数据结构与权限的改动，以及人指定的紧急修复：走普通 PR，**不使用**该 Skill。分支不以 `feat/req-` 开头，不改 `openspec/` 与 `tests/acceptance/`。

### 项目命令
> 从仓库根目录执行。没有的写“无”，不要留空。

| 用途 | 命令 |
| :--- | :--- |
| 安装依赖 | `npm ci` |
| 数据库迁移 | `npm run migrate` |
| 构建与静态检查 | `npm run check` |
| 单元测试 | `npm run test:unit` |
| 全量回归 | `node scripts/init-worktree-env.mjs -- npm run test:all` |
| 验收测试（`tests/acceptance/`） | `node scripts/init-worktree-env.mjs -- npm run test:acceptance` |
| 启动后端 / 前端 | `node scripts/init-worktree-env.mjs -- npm start` / 无 |
