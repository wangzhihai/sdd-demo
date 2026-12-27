# 交付验收报告：[REQ-004] 查询会员已领取的优惠券

- **需求分支**：`feat/req-004-member-claims`
- **代码审验基线（Verified SHA）**：`1a08acec7184300bedb530304bf129d6d276aab8`
- **业务规格基线（Spec SHA）**：`dc6fa7a7b75cbe5917a61bc3f593a465a673b961`（Spec 版本 `v1.0`）
- **PR**：https://github.com/wangzhihai/sdd-demo/pull/2（CI 与基线检查均以 PR 当前提交的实际结果为准，不在此抄录）
- **已合入的主干基线**：`776a09209447bba03c7996ed7eea9f2cfb848806`
- **审验结论**：`PASS`（第 1 次审验。实现：`codex/gpt-6.3-astra`；审验：`claude/claude-opus-5-6`）
- **放行判定**：`放行`

## 1. 变更摘要与逐条验收结果
> 新增 `GET /claims?memberId=`：按会员号查询其当前已领取的全部优惠券，含券名称与领取时间。

| 编号 | 验收条件 / 数据不变量摘要 | 状态 | 验证证据（测试命令/退出码/截图） |
| :--- | :--- | :--- | :--- |
| AC-01 | 恰好返回该会员领取的全部券，每项含券编号、名称、领取时间，不混入他人记录 | 通过 | AC-01 用例，`npm run test:acceptance` (exit 0, 共 50 passed)；`npm run test:all` (exit 0, 共 30 passed)；`evidence/req-004-verify-1.log` |
| AC-02 | 按领取时间从新到旧排列，时间相同时编号大的在前 | 通过 | AC-02 用例，`npm run test:acceptance` (exit 0, 共 50 passed)；`npm run test:all` (exit 0, 共 30 passed)；`evidence/req-004-verify-1.log` |
| AC-03 | 从未领取或已全部取消时，返回 200 与空列表 | 通过 | AC-03 用例，`npm run test:acceptance` (exit 0, 共 50 passed)；`npm run test:all` (exit 0, 共 30 passed)；`evidence/req-004-verify-1.log` |
| AC-04 | 取消后不再出现；重新领取后恰好一次，时间为重新领取的时间 | 通过 | AC-04 用例，`npm run test:acceptance` (exit 0, 共 50 passed)；`npm run test:all` (exit 0, 共 30 passed)；`evidence/req-004-verify-1.log` |
| AC-05 | 会员号去掉首尾空白后区分大小写精确匹配，支持特殊字符 | 通过 | AC-05 用例，`npm run test:acceptance` (exit 0, 共 50 passed)；`npm run test:all` (exit 0, 共 30 passed)；`evidence/req-004-verify-1.log` |
| AC-06 | `memberId` 缺失、为空、全为空白、重复或含 NUL 字符时返回 400 | 通过 | AC-06 用例，`npm run test:acceptance` (exit 0, 共 50 passed)；`npm run test:all` (exit 0, 共 30 passed)；`evidence/req-004-verify-1.log` |
| INV-01 | 与领取、取消并发或领取失败时，绝不出现未提交、失败或已取消的领取，不重复，不因并发返回 500 | 通过 | INV-01 用例，`npm run test:acceptance` (exit 0, 共 50 passed)；`npm run test:all` (exit 0, 共 30 passed)；`evidence/req-004-verify-1.log` |
| INV-02 | 查询绝不改变 `coupons` 与 `claims` | 通过 | INV-02 用例，`npm run test:acceptance` (exit 0, 共 50 passed)；`npm run test:all` (exit 0, 共 30 passed)；`evidence/req-004-verify-1.log` |

表中命令均经 `node scripts/init-worktree-env.mjs --` 执行。审验 Worker 在同一提交上另行运行 `npm run check`（exit 0）。完整审验报告见 `evidence/req-004-verify-1-report.md`，其中的绝对路径指向审验 Worktree，同名文件已收入 `evidence/`。

**返工记录**：无。

## 2. 需要人确认的事项
- **CI 未复验项**：无
- **豁免的 Major**：无
- **默认假设（P1）**：
  - [A1] `claimedAt` 只有毫秒精度，不足 1 毫秒的部分舍去，不四舍五入。
  - [A2] “首尾空白”以领取接口现有的 JavaScript `trim()` 为准，含全角空格与不换行空格。
  - [A3] “该次领取的时间”取 `claims.created_at`，即领取事务的开始时间，与 `design.md` 一致。
  - [A4] 参数名区分大小写：`memberid`、`memberId[]` 属于未约定的参数，单独出现时按 `memberId` 缺失处理。
- **未执行项及原因**：无
- **遗留风险 / 非阻塞建议**：
  - [Minor] 超长会员号能领取，但查询返回 431 与空响应体（`src/app.mjs:98`）。实测 16000 个 `a` 可查，16384 个 `a` 不可查；只有高度重复的超长会员号才会触发。如要处理，须另立需求约定会员号的长度上限。
  - [Minor] 编码不合法的会员号（如 `%E0%A4`）不报错，而是按替换字符 `U+FFFD` 匹配（`src/app.mjs:93`、`src/validate.mjs:14`）。规格只约定了正确编码的情况。
  - 审验的范围外观察：`npm run check` 不含 `src/validate.mjs`，此情况先于本需求存在。
  - 没有登录与权限，知道会员号即可查询；没有分页与数量上限；按会员查询需扫描整张 `claims` 表（均为冻结规格已说明的取舍）。

## 3. 人工验收与预览入口
1. 切到工作区或拉取分支 `feat/req-004-member-claims`；
2. 执行启动命令：`node scripts/init-worktree-env.mjs -- npm start`，服务地址以启动输出为准；
3. 建议重点验证路径：创建两张券 → 以 `m1` 先后领取 → `GET /claims?memberId=m1`（两张都在，后领的在前，含名称与时间）→ 取消其中一张 → 再查（只剩一张）→ `GET /claims?memberId=nobody`（空列表）→ `GET /claims`（400）。
