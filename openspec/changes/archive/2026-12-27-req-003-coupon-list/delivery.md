# 交付验收报告：[REQ-003] 优惠券列表

- **需求分支**：`feat/req-003-coupon-list`
- **代码审验基线（Verified SHA）**：`0117a1366187ed98018d904c67fed3e076ab5d97`
- **业务规格基线（Spec SHA）**：`727b2160dfc02c6ea05dc240081432fc4ee6bcae`（Spec 版本 `v1.0`）
- **PR**：无（本机仓库）
- **已合入的主干基线**：`0ea59bcaca08e0960a1a6e223c59f3d0874cea7a`
- **审验结论**：`PASS`（第 1 次审验。实现：`codex/gpt-6.3-astra`；审验：`claude/claude-opus-5-6`）
- **放行判定**：`放行`

## 1. 变更摘要与逐条验收结果
> 新增 `GET /coupons`：按页返回优惠券与总数，可用 `available=true` 只看还有名额的券。

| 编号 | 验收条件 / 数据不变量摘要 | 状态 | 验证证据（测试命令/退出码/截图） |
| :--- | :--- | :--- | :--- |
| AC-01 | 不带参数时返回第 1 页 20 条，新建的在前，字段恰好四个，附总数 | 通过 | AC-01 用例，`npm run test:acceptance` (exit 0, 共 32 passed)，`evidence/05-final-verification.log` |
| AC-02 | 数据不变时逐页翻完，不重复、不遗漏 | 通过 | AC-02 用例，`npm run test:acceptance` (exit 0, 共 32 passed)，`evidence/05-final-verification.log` |
| AC-03 | 没有数据或页码越界时返回 200、空数组与真实总数 | 通过 | AC-03 用例，`npm run test:acceptance` (exit 0, 共 32 passed)，`evidence/05-final-verification.log` |
| AC-04 | 参数不合法、为空或重复时返回 400，并指明参数名 | 通过 | AC-04 用例，`npm run test:acceptance` (exit 0, 共 32 passed)，`evidence/05-final-verification.log` |
| AC-05 | `available=true` 只返回并统计 `claimed < stock` 的券 | 通过 | AC-05 用例，`npm run test:acceptance` (exit 0, 共 32 passed)，`evidence/05-final-verification.log` |
| AC-06 | 不传 `available` 与传 `false` 结果相同，包含全部券 | 通过 | AC-06 用例，`npm run test:acceptance` (exit 0, 共 32 passed)，`evidence/05-final-verification.log` |
| AC-07 | 最后一个名额被领取后，该券立即消失，`total` 减 1 | 通过 | AC-07 用例，`npm run test:acceptance` (exit 0, 共 32 passed)，`evidence/05-final-verification.log` |
| INV-01 | 与创建、领取并发时，同一响应的列表与总数一致，筛选结果中没有无名额的券 | 通过 | INV-01 用例，`npm run test:acceptance` (exit 0, 共 32 passed)，`evidence/05-final-verification.log` |
| INV-02 | 查询不改变 `coupons` 与 `claims` | 通过 | INV-02 用例，`npm run test:acceptance` (exit 0, 共 32 passed)，`evidence/05-final-verification.log` |

审验 Worker 在同一提交上另行运行 `npm run check`（exit 0）、`npm run test:unit`（exit 0，4 passed）、`npm run test:all`（exit 0，23 passed），日志均在 `evidence/05-final-verification.log`。完整审验报告见 `evidence/report.md`，其中的绝对路径指向审验 Worktree，同名文件已收入 `evidence/`。

**返工记录**：无。

## 2. 需要人确认的事项
- **CI 未复验项**：全部：没有独立 CI，仅在本机重跑
- **豁免的 Major**：无
- **默认假设（P1）**：
  - [A1] `page` 默认 1、最大 1000000；`pageSize` 默认 20、最大 100；超出时返回 400，不自动修正（已写入冻结规格）。
  - [A2] 未约定的参数一律忽略（已写入冻结规格）。
  - [A3] 多个参数同时不合法时，只保证返回 400，不约定先指出哪一个。
  - [A4] INV-01 的“应有数量”按 `min(pageSize, max(0, total - (page - 1) * pageSize))` 计算。
- **未执行项及原因**：无
- **遗留风险 / 非阻塞建议**：
  - [Minor] 查询先取出全部符合条件的券再排序，没有用到主键顺序，数据量大时变慢（`src/app.mjs:70`）。审验实测经接口查询：1000 行约 2 ms，10 万行约 40 ms，100 万行约 344 ms；结果正确。
  - [Nit] `test/integration/list.test.mjs` 有三处发现不了错误实现，已由新增的验收测试覆盖。
  - 页码分页的已知代价：翻页期间有新建、领取或取消时，相邻两页可能重复或漏掉个别券。
  - 列表没有登录与权限，任何调用方都能看到全部优惠券（冻结规格的排除项）。
  - 验收测试使用临时库 `<当前测试库名>_req003`，结束时自动删除；测试进程被强制终止时会残留，下次运行会先清除，若不再运行则须手动删除。

## 3. 人工验收与预览入口
1. 切到工作区或拉取分支 `feat/req-003-coupon-list`；
2. 执行启动命令：`node scripts/init-worktree-env.mjs -- npm start`，服务地址以启动输出为准；
3. 建议重点验证路径：创建库存为 1 与库存为 0 的券 → `GET /coupons`（两张都在，新建的在前）→ `GET /coupons?available=true`（只有库存为 1 的）→ 领取该券 → 再查 `available=true`（消失）→ 取消领取 → 再查（重新出现）→ `GET /coupons?pageSize=101`（400）。
