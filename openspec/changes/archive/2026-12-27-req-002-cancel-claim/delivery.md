# 交付验收报告：[REQ-002] 会员取消领取优惠券

- **需求分支**：`feat/req-002-cancel-claim`
- **代码审验基线（Verified SHA）**：`5385ce823addb5250493d8ffa9ce9f65b5646aeb`
- **业务规格基线（Spec SHA）**：`8b3d99aa3bac0f7e381f151d655acc01b3f7dc91`（Spec 版本 `v1.0`）
- **PR**：无（本机仓库）
- **已合入的主干基线**：`16af7ae89267236c773f0a4b5029540bd228c4ea`
- **审验结论**：`PASS`（第 2 次审验；第 1 次为 `CHANGES_REQUESTED`。实现：`codex/gpt-6.3-astra`，另有 1 个由人补充的提交，见第 2 节；审验：`claude/claude-opus-5-6`）
- **放行判定**：`放行`

## 1. 变更摘要与逐条验收结果
> 新增 `POST /coupons/:id/claims/cancel`：会员取消自己的领取，名额立即退回，他人与本人都可以再次领取。

| 编号 | 验收条件 / 数据不变量摘要 | 状态 | 验证证据（测试命令/退出码/截图） |
| :--- | :--- | :--- | :--- |
| AC-01 | 取消成功返回 200，删除本人的领取记录，`claimed` 恰好减 1，不影响他人 | 通过 | 2 个 AC-01 用例，`npm run test:acceptance` (exit 0, 共 21 passed)，`evidence/11-final-acceptance.log` |
| AC-02 | 名额退回后，其他人可以领取 | 通过 | AC-02 用例，`npm run test:acceptance` (exit 0, 共 21 passed)，`evidence/11-final-acceptance.log` |
| AC-03 | 取消后，本人在仍有名额时可以再次领取 | 通过 | AC-03 用例，`npm run test:acceptance` (exit 0, 共 21 passed)，`evidence/11-final-acceptance.log` |
| AC-04 | 未领取或已取消时返回 404“未领取”，数据不变 | 通过 | AC-04 用例，`npm run test:acceptance` (exit 0, 共 21 passed)，`evidence/11-final-acceptance.log` |
| AC-05 | 优惠券不存在时返回 404；参数错误时返回 400 | 通过 | 2 个 AC-05 用例，`npm run test:acceptance` (exit 0, 共 21 passed)，`evidence/11-final-acceptance.log` |
| INV-01 | 同一会员并发取消只成功一次，不多退名额 | 通过 | 2 个 INV-01 用例，`npm run test:acceptance` (exit 0, 共 21 passed)，`evidence/11-final-acceptance.log` |
| INV-02 | 取消与领取并发时不超发、不因死锁返回 500，`claimed` 等于领取记录数 | 通过 | 4 个 INV-02 用例，`npm run test:acceptance` (exit 0, 共 21 passed)，`evidence/11-final-acceptance.log` |
| INV-03 | 取消中途失败时返回 500 并整体回滚，恢复后可以取消 | 通过 | 6 个 INV-03 用例，`npm run test:acceptance` (exit 0, 共 21 passed)，`evidence/11-final-acceptance.log` |

审验 Worker 在同一提交上另行运行：`npm run check`（exit 0，`evidence/10-final-check.log`）、`npm run test:all`（exit 0，17 passed，`evidence/12-final-test-all.log`）。完整审验报告见 `evidence/report.md`，第 1 次审验报告见 `evidence/round-1-report.md`；报告中的绝对路径指向审验 Worktree，所引用的第 1 次日志未收入本目录。

**返工记录（1 轮）**：第 1 次审验发现 1 个 Blocker（取消没有先锁优惠券，与领取并发时死锁并返回 500）与 1 个 Major（取消中途数据库连接中断时服务进程崩溃），均已在 `85c3bc2` 修复并通过复验。

## 2. 需要人确认的事项
- **CI 未复验项**：全部：没有独立 CI，仅在本机重跑
- **豁免的 Major**：无
- **默认假设（P1）**：
  - [A1] 取消请求的请求体为 `null` 时，视作缺失会员号，返回 400。
  - [A2] “数据库操作失败”包括数据库连接中断。
  - [A3] 优惠券不存在且请求体也不合法时，先返回 400，与领取接口一致。
  - [A4] 取消尚未提交时，对已领完的券发起领取会立即返回 409“已领完”，不等待取消完成。
- **未执行项及原因**：无
- **由人补充的提交**：`fdd36da`（整理取消领取的查询）在第一轮 `integrate` 检查之后加入，主 Agent 按要求未审阅其内容。它去掉了设计要求的 `SELECT ... FOR UPDATE`，是第 1 次审验中 Blocker 的原因；`85c3bc2` 已恢复这把锁。
- **对现有代码的附带改动**：领取接口在“已领完”时改为复用同一数据库连接，避免高并发时耗尽连接池；`createApp` 为连接池统一增加错误监听并记录日志，领取等现有接口在连接中断时也不再使进程退出。现有接口的入参、返回与错误码不变。
- **遗留风险 / 非阻塞建议**：
  - [Minor，存量] `memberId` 含 NUL 字符时，领取与取消都返回 500，而不是 400（`src/validate.mjs:9`）。
  - [Minor] 借出期间的连接中断只有验收测试覆盖，只跑 `test:all` 时发现不了退化（`src/app.mjs:98`）。
  - 与领取接口一样没有身份校验，知道会员号即可代为取消；取消后不留痕迹（冻结规格已说明）。

## 3. 人工验收与预览入口
1. 切到工作区或拉取分支 `feat/req-002-cancel-claim`；
2. 执行启动命令：`node scripts/init-worktree-env.mjs -- npm start`，服务地址以启动输出为准；
3. 建议重点验证路径：创建库存为 1 的券 → m1 领取 → m2 领取（409）→ m1 取消（200）→ m2 领取（201）→ m1 再次取消（404“未领取”）。
