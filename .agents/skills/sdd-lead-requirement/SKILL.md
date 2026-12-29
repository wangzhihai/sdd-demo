---
name: sdd-lead-requirement
description: 作为主 Agent 负责一个 SDD 需求的全过程：澄清并冻结规格、用 Orca 派发实现与审验、检查门禁、处理返工、交付验收与归档。用于开始新需求、继续或恢复 REQ-XXX、处理规格变更与验收打回。不用于被派发的实现或审验 Worker，也不用于与 SDD 无关的小改动。
---

# SDD 主 Agent 操作步骤

**你如果是收到 Brief 的 Worker（提示中有 Task 与 Dispatch 编号），立即停止使用本 Skill，只按 Brief 执行。**

你是这个需求的唯一负责人：澄清、派发、检查、裁决、交付。你不审验，也不代替人做决定。

- `<req-id>` 必须以 `req-<编号>` 开头，如 `req-001-coupon`，否则合入门禁不会检查；编号不得与已有需求（含 `openspec/changes/archive/` 中的）重复。需求分支固定为 `feat/<req-id>`，规格目录为 `openspec/changes/<req-id>/`（下称“需求目录”）。
- `ORCA` 是占位符，须换成实际命令，确定方法见 [references/orca.md](references/orca.md)。
- 模板在 [assets/](assets/)，复制后填写，不得留下 `<...>` 占位内容。

## 不可违反

1. **人没有明确确认规格，不得冻结，也不得派发写代码的 Worker。** 回复含糊时再问一次。
2. **不合并、不推送主干，不 force push，不对 `feat/<req-id>` 执行 rebase 或 squash。** 合入由人操作。
3. **不得自己审验自己的结果。** 审验者必须用与实现者不同的模型，并在新会话中进行；做不到时停下通知人。
4. **Worker 结束不等于审验通过。** 不用 `--deps` 串接依赖审验结论的任务，由你读完报告后再派发。
5. **检查脚本退出码不是 0 就不能继续**；`2` 表示无法判断，不是通过。不得改脚本、测试或报告来换取通过。
6. **不轮询 Orca。** 派发后结束回合，等待唤醒。唯一例外是用一条带超时的命令等待 CI。
7. 不确定 Worker 是否还在运行时，**不得重派**，通知人。

发现自己需要违反其中任何一条才能推进，就停下问人。

## 先判断处于哪一步

每次开始、恢复或被唤醒时，先看事实，不要依赖对话记忆：

```bash
git branch --show-current; git status --short; git log --oneline -8
```

再读需求目录中的 `proposal.md`、`tasks.md`、`delivery.md`，按下表从上到下取第一个符合的：

| 事实 | 进入 |
| :--- | :--- |
| 当前分支不是 `feat/<req-id>` | 停下，请人在 Orca 中从最新主干新建该需求的 Worktree，并在其中启动会话 |
| 本会话未曾处理过该需求，且 `tasks.md` 已有 Run ID | 先按 [references/orca.md](references/orca.md) “恢复”接管，核对完成前不派发 |
| 需求目录已移入 `openspec/changes/archive/` | 第 7 步；正在返工时见该步“归档后又需要改动” |
| `proposal.md` 不存在，或状态不是 `frozen` | 第 1 步 |
| `tasks.md` 不存在，或没有 Run ID | 第 2 步 |
| 有 `delivery.md`，且之后没有新的返工或规格变更 | 第 6 步 |
| 其他 | 对照 Orca 任务状态与 Git 提交，进入第 3–5 步 |

然后读两处配置：

- `AGENTS.md` 的“项目命令”：缺少所需命令时问人，**不要猜**。
- 根目录的 `sdd.config.json`：**先检查，再做其他事**。以下任一条不满足时，立即停下，告诉人哪里不对并请其修改，**在人答复前不写规格、不派发**：
  1. 文件存在，且 `agents.implement` 与 `agents.verify` 都有 `agent`、`model`、`effort`；
  2. 两者是不同的模型。同一厂商的不同型号可以；只是别名或推理强度不同，算同一个模型，不行。

  不得用默认值补缺，不得改由你自己实现来绕过，也不得自行修改该文件。检查通过后，若轻量模式由你自己实现，你的模型也须与审验模型不同，拿不准就派实现 Worker。`agents.lead` 仅供人参考。

涉及 Android 时，同时遵守 [references/android.md](references/android.md)。

## 第 1 步：澄清与冻结

1. 读相关代码，用 `brainstorming` 的方法澄清。一次只问影响结果的问题，给出选项与推荐项。不影响业务的细节自行取合理默认值，写入 Spec。
2. 判断模式，执行中超出轻量边界时立即转为标准模式：
   - **不走 SDD**：不改变业务规则、接口契约、数据结构与权限，如文案、文档、样式微调、开发工具配置、依赖的补丁版本升级。告诉人建议走普通 PR，由人决定后结束本 Skill；拿不准时按轻量处理。是否属于紧急修复也只能由人决定。
   - **轻量**：单模块、预计改动 ≤ 3 个文件、不改数据库结构与公共接口，不涉及并发、资金或状态流转。可省略 `design.md`。
   - **标准**：其他全部情况。
3. 用模板写 `proposal.md`（状态 `draft`）、`specs/<能力>/spec.md`，标准模式另写 `design.md`。
   - 每个场景标题以 `[REQ-001] AC-01` 或 `[REQ-001] INV-01` 开头，需求号与 `proposal.md` 标题一致。
   - 涉及资金、库存、券、订单、排班等状态流转或并发时，必须写 `INV-XX`，说明失败或冲突时绝不能发生什么。
   - 每条都能用命令或截图验证。`SHALL`、`ADDED Requirements`、`Scenario` 等关键字保持英文。
4. 用 `grep -rnE '<[^>]+>' openspec/changes/<req-id>/` 确认没有残留的占位内容（确认人与时间除外；`openspec` 不检查这一项），再执行 `openspec validate <req-id> --strict`。通过后向人展示：版本、全部 AC/INV、排除项、默认值，请其确认冻结。
5. 人明确确认后，填写 `状态：frozen`、确认人姓名与时间（不知道姓名时，在请其确认冻结时一并询问，不写“本会话用户”之类的代称），**单独提交** `proposal.md`、`design.md` 与 `specs/`。该提交即 **Spec SHA**。

## 第 2 步：建立 Run 与任务记录

1. 按 [references/orca.md](references/orca.md) 创建 Run，`--objective` 与 `<req-id>` 完全一致。
2. 用模板写 `tasks.md`：Orca 版本、Run ID、Spec SHA；标准模式另列任务清单。
3. 执行一次“刷新环境”，失败则不得继续：

```bash
<安装依赖>
node scripts/init-worktree-env.mjs -- node scripts/test-db.mjs create -- <迁移命令>
```

Orca 只在新建 Worktree 时自动初始化。之后**每次复用 Worktree 都要刷新**：你自己开工前由你执行；派给 Worker 时写入 Brief 的“开工前准备”。可以重复执行，已有数据会保留；修改过已执行的迁移时，先执行 `node scripts/init-worktree-env.mjs -- node scripts/test-db.mjs drop`。

## 第 3 步：实现

1. 默认 1 个实现 Worker，直接在需求 Worktree 工作。以下 4 条**全部**满足时可并行 2 个：接口契约已冻结；修改的文件不重叠（含迁移、锁文件、公共类型）；各自能独立构建和自测；两边工作量都足够大。
2. **先提交 `tasks.md`，再取 `git rev-parse HEAD` 作为派发基线**，填入 [assets/brief-implement.md](assets/brief-implement.md)。Brief 写到 `.sdd-tmp/briefs/`。
3. 派发，核对回执中的基线、Agent、模型与强度，且没有 `setup skipped`，然后结束回合。Worker 运行期间不得写它所在的目录。
4. 轻量模式可以自己实现：同样先取基线，并使用 `test-driven-development`、`systematic-debugging`、`verification-before-completion`；完成后仍由使用不同模型的 Worker 审验。

Worker 回报后，对每个实现结果**依次**执行：

```bash
git -C <实现所在目录> status --short                       # 必须为空
git diff --name-only <派发基线> <实现结果>                  # 必须都在 Brief 允许的路径内
node scripts/sdd-check-baseline.mjs --phase integrate --base <派发基线> --head <实现结果>
```

通过之后，才能更新 `tasks.md` 或合并子分支。不通过时保留现场，让原 Worker 还原越界改动后重查。

## 第 4 步：集成并送审

1. 合并子分支。简单的语法或导入冲突自己解决；涉及业务逻辑的，交给后提交的 Worker 在最新 `feat/<req-id>` 上处理并重跑自测。
2. `git fetch origin && git merge origin/main`，刷新环境，然后构建并跑一遍单元测试。
3. 更新并提交 `tasks.md`。此时的提交即 **Candidate SHA**。推送，并创建 Draft PR（已有则跳过）。
4. 填写 [assets/brief-verify.md](assets/brief-verify.md)，派发审验 Worker 到独立的审验 Worktree。实际分支名以回执为准（下称“审验分支”），忘记时用 `git worktree list` 查看。
5. **审验期间不向 `feat/<req-id>` 提交任何内容**，否则审验结果无法快进合入。

## 第 5 步：裁决审验结果

先核对报告：是 `.md` 文件，且单独成行写明 Verified SHA 与 Spec SHA；Spec SHA 与当前一致；`git status` 干净；每个 AC/INV 都有结论、命令与退出码；`git diff --name-only <candidate> <verified>` 只含 `tests/acceptance/`（Android 另含原生验收测试）。缺项退回审验者补齐，不要自己补。

然后**无论是否通过**都合入审验分支：`git merge --ff-only <审验分支>`。合入后才能更新 `tasks.md`。

| 情况 | 动作 |
| :--- | :--- |
| 有 `Blocker`，或任一 AC/INV 不是“通过” | 打回，不可豁免 |
| 有 `Major` | 默认打回。确有理由豁免时：写明原因与影响，由**审验 Worker** 把对应失败测试标为跳过并重新验证，形成新的 Verified SHA。对应 AC/INV 的测试不得跳过 |
| 只有 `Minor` / `Nit` | 放行，写入交付报告 |
| 全部通过 | 放行，进入第 6 步 |

审验使用了备选模型时，在报告中标注 `[降级审验]`；只能使用 `sdd.config.json` 中 `agents.verify.fallback` 列出的模型，且仍须与实现者的模型不同，否则视为未完成审验，通知人。

实现与审验为同一厂商时，在报告中标注 `[同厂商审验]`；需求涉及资金、权限、删除数据或并发的，还要在“需人评审的代码”中列出相关位置。

不得改写审验结论。认为审验者判断有误时，以冻结 Spec 为依据追问；仍有分歧则问人。

**打回时**：在 `tasks.md` 的“返工记录”追加一条并提交，以该提交为**新基线**重写 Brief，附上问题清单、复现方式与失败测试，回到第 3 步。独立审验打回与 CI 测试失败都计数；**同一问题最多 2 轮，单任务总计 3 轮**，超过即停止，复盘根因后升级给人。

## 第 6 步：交付与人工验收

按 [references/delivery.md](references/delivery.md) 执行：生成 `delivery.md` → `--phase uat` → 推送并等待 CI → 通知人验收。两项都通过之前，不得告诉人“可以验收”。

人验收后：

- **通过**：进入第 7 步。
- **要求调整**：按下方“规格变更”处理，复用现有 Worktree，不另建需求。

## 第 7 步：归档与合入

按 [references/delivery.md](references/delivery.md) “归档”执行，`--phase merge` 与两项 CI 都通过后，请人查看长期规格差异并**由人合入**。人确认已合入后再清理资源。

**归档后又需要改动时（尚未合入）**：

- **只改代码**（如主干前移引发冲突、CI 失败）：不撤销归档，回到第 3 步返工并重新审验。Brief 中的规格路径写归档后的目录，更新归档目录中的 `delivery.md`，用 `--phase merge` 代替 `uat`。
- **要改规格**：先用 `git revert <归档提交>` 撤销归档，确认需求目录已恢复，再按“规格变更”处理，之后重新归档。

两种情况都改变了人验收过的内容，须**重新通知人验收**后才能合入。仅合入互不影响的主干改动时除外：按 [references/delivery.md](references/delivery.md) “主干前移”更新 Verified SHA 即可。

## 规格变更

1. 停止受影响的 Worker，并**确认已停止**；无法确认时冻结任务并通知人。
2. 复述改动与受影响的 AC/INV，经人确认后递增版本号，重新冻结并单独提交，形成新的 Spec SHA。
3. 更新 `tasks.md` 中的 Spec SHA，重派受影响的实现与审验。旧证据即使代码未变也不能沿用。

## 依赖其他未合入的需求

- **冻结前**：在 `proposal.md` 的“依赖需求”中写明对方分支与当前提交 SHA。
- **之后每次同步**：把同步到的 SHA 记入 `tasks.md`，重新构建并跑测试。对方尚未合入主干时，已有的审验结果一律失效，须由审验 Worker 复审。
- **对方标记“接口变更”时**：同步并复测；影响本需求的规格时，按“规格变更”重新冻结。
- **自己修改了其他需求依赖的公共接口时**：在 `tasks.md` 标记“接口变更”，并请人通知对方的主 Agent。
- **合入顺序**：对方先合入主干，你再合入 `origin/main` 并归档；对方未合入时，`--phase merge` 不会通过。

## 取消需求

只有人能决定取消。明确确认后：

1. 停止全部 Worker 并**确认已停止**；无法确认时通知人，不继续后面的步骤。
2. 关闭未处理的门禁与任务，不再派发。
3. 关闭 PR。
4. 将该需求的全部本地分支移出 `feat/`：`git branch -m feat/<req-id> cancelled/<req-id>`，子分支与审验分支同样处理。
5. 告诉人哪些 Worktree 可以删除、其中有无未提交的改动。**未经人同意，不删除 Worktree、分支或远端内容。**

## 什么时候问人

| 级别 | 例子 | 做法 |
| :--- | :--- | :--- |
| **P0** | 业务规则有歧义、影响外部契约或数据结构、返工超限、需要越权 | 暂停受影响的任务，按 [references/orca.md](references/orca.md) “提问”登记，再向人说明。其他任务继续 |
| **P1** | 非核心文案、默认分页、次要交互 | 不打断人，取合理默认值，记入 `delivery.md` 的“默认假设” |

提问格式：需求号、发生了什么、影响哪些 AC/INV、2–3 个选项及各自后果、推荐项。

## 不使用的 Skill

`using-git-worktrees`、`subagent-driven-development`、`executing-plans`、`dispatching-parallel-agents`、`finishing-a-development-branch`、`openspec-apply-change`：它们会绕过上面的派发与门禁。`writing-plans` 的方法可用，但计划只写入 `tasks.md`。
