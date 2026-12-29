# Orca 命令

目录：[确定命令](#确定命令) · [派发](#派发) · [被唤醒时](#被唤醒时) · [提问](#提问) · [失联与停止](#失联与停止) · [恢复](#恢复) · [释放](#释放)

## 确定命令

1. 设置了环境变量 `ORCA_CLI_COMMAND` 时用它的值；否则 Linux 用 `orca-ide`，macOS / Windows 用 `orca`。**Linux 上不要运行 `orca`**，那通常是屏幕阅读器。
2. 每个会话先读一次与本机版本匹配的指南：`ORCA skills get orchestration`。命令参数与下文不一致时，以本机输出为准；**流程规则仍以本 Skill 为准**。
3. 多行内容写入文件再传参，不使用 heredoc。命令失败时只按它的提示处理，不自行换新请求重试。

## 派发

```bash
ORCA orchestration run-create  --environment local --objective "<req-id>"
ORCA orchestration task-create --environment local --run <run_id> --spec-file <brief.md> --task-title "<标题>"
```

`<实现>` 与 `<审验>` 指 `--agent <工具> --model <模型> --effort <强度>`，分别取自 `sdd.config.json` 的 `agents.implement` 与 `agents.verify`，**每次派发都要带全**。派发前确认配置齐全且两者是不同模型；不符合，或 Orca 不接受该模型时，停下问人，不自行换模型或改配置。

| 场景 | `worker-start` 参数 |
| :--- | :--- |
| 单个实现 Worker，或返工 | `--worktree current <实现>` |
| 并行实现 | `--worktree new-child --base-branch feat/<req-id> --name <req-id>-be <实现> --setup run`（另一个用 `-fe` 或 `-app`） |
| 首次审验 | `--worktree new-child --base-branch feat/<req-id> --name <req-id>-verify <审验> --setup run` |
| 复验、并行子分支返工 | `--worktree <已有 Worktree 的选择器> <实现>`（复验用 `<审验>`），选择器用 `ORCA worktree list --json` 查询 |

```bash
ORCA orchestration worker-start --environment local --run <run_id> --task <task_id> <上表参数>
```

- **`--base-branch` 不可省略**：新 Worktree 默认从仓库默认分支创建，Worker 会读不到冻结 Spec。启动后核对回执中的 `baseRef` 与实际分支名。
- **回执中出现 `setup skipped` 时，立即 `worker-stop` 并通知人**：Worker 已在没有依赖和测试库的环境中启动，不得采用它的结果。原因通常是 `orca.yaml` 未获批准，加 `--setup run` 无效。人批准后，在该 Worktree 中手动安装依赖并初始化，再用 `--retry-of` 重试。
- 需要修改 `orca.yaml` 时先问人：它在沙箱之外运行，且改动后 Orca 不会再请人确认。
- 复用已有 Worktree 时 Orca **不会**重新初始化，须在 Brief 中填写“开工前准备”；复验还要先清空 `.sdd-tmp/evidence/`，并删库再重建。
- 每轮返工、每次审验都建**新任务**并写新 Brief。复验要新开 Worker，不续用上次的审验会话，以保持独立。
- 默认回执不显示模型。启动后执行 `ORCA orchestration worker-show --dispatch <dispatch_id> --json --full`，核对 `launch.effective` 中的 Agent、模型与强度，与配置不一致时 `worker-stop` 并通知人。`worker-start` 本身不加 `--json`，以便看到 `setup skipped` 提示。
- `--timeout-ms` 只是启动等待时间，不是任务时限；预期时长写在 Brief 中。
- 本需求同时运行的 Worker 不超过 2 个，含审验与等待 CI 的 Worker。
- 启动完成后**结束回合**。

## 被唤醒时

1. 处理收到的全部消息。
2. Worker 正常结束：读取回报中的提交号，回到 SKILL.md 对应步骤检查。
3. `ORCA orchestration task-list --environment local --run <run_id> --ready --brief` 查看就绪任务，决定下一步。
4. 没有可做的事时结束回合。

## 提问

| 情形 | 做法 |
| :--- | :--- |
| Worker 提问，且冻结 Spec 中有明确答案 | `ORCA orchestration reply --id <message_id> --body '<答案>'` |
| Worker 提问，需要人决定 | **问人之前先执行** `ORCA orchestration send --to dispatch:<dispatch_id> --thread-id <message_id> --subject '正在询问人' --body '<问题>'`，再问人；得到答复后 `reply` |
| 你自己有 P0 问题，影响尚未派发的任务 | `ORCA orchestration gate-create --task <task_id> --question '<问题>'`，再问人；得到答复后 `gate-resolve --id <gate_id> --resolution '<答复>'` |
| 你自己有 P0 问题，但没有未派发的任务 | 先建一个标题为“等待决策：…”的任务再登记门禁；解决后执行 `task-update --id <task_id> --status completed --result '<答复>'`，**不要派发它** |

- **Worker 的提问没有处理就结束回合，Orca 会立即让 Worker 自行决定。** 因此 `reply` 与“正在询问人”必须二选一，发送成功后才能结束回合。即使用户只让你转告问题，也要先发。
- Worker 仍自行决定了需要人决定的问题时，该结果作废，问人后用新任务重做。
- 只写在聊天里的问题不会出现在人的汇总中，因此 Run 建立后的 P0 问题都要登记。
- 任务有活跃 Worker 时 `gate-create` 会报错，须先停止并确认已停止。
- Worker 请求权限时，**只有人能批准**。你可以用 `ORCA orchestration deny --dispatch <dispatch_id> --prompt <approval_id> --reason '<原因与替代做法>'` 拒绝。

## 失联与停止

- 收到 `lost`：先 `ORCA orchestration worker-show --dispatch <dispatch_id>`。结果为 `unverifiable` 时**不得重派**，通知人。
- 确认原进程已退出，且失败原因已消除后，先按下文“重试前整理”，再在同一任务上重试：`ORCA orchestration worker-start --environment local --run <run_id> --task <task_id> --retry-of <dispatch_id>`。它会沿用原 Worktree、Agent 与 Brief，**不要再传 `--worktree`、`--base-branch`、`--name`、`--setup`**，否则会报错或另建一个 Worktree。只有原 Worktree 从未建成时才用原来的完整参数。连续失败 3 次会熔断，不得新建任务绕过。
- 停止：`ORCA orchestration worker-stop --dispatch <dispatch_id>`。返回 `stop_unknown` 时按失联处理。
- `worker-abandon` 不会停止进程，不能当作停止使用。

**重试前整理**（只在确认原进程已退出后进行；先看 `git status --short` 与 `git log`）：

- **实现 Worker**：有未提交的改动时，提交为 `wip: 中断前的进度`，派发基线不变。重试启动后，用 `ORCA orchestration send --to dispatch:<新 dispatch_id> --subject '已有进度' --body '<说明>'` 告诉它。
- **审验 Worker**：先备份，再退回候选提交。在审验 Worktree 中执行：

```bash
git branch --show-current                          # 必须是审验分支，不能是 feat/<req-id>
git add -A && git commit -m "wip: 中断前的审验内容"   # 没有改动时跳过
git branch backup/<req-id>-verify-<第几次>
git reset --hard <candidate-sha>
rm -rf .sdd-tmp/evidence
node scripts/init-worktree-env.mjs -- node scripts/test-db.mjs drop
node scripts/init-worktree-env.mjs -- node scripts/test-db.mjs create -- <迁移命令>
```

  重试后的审验须从头执行全部验证，中断前的结果不能作为证据。

## 恢复

会话重启或接手别人的需求时，**全部核对完成前不派发**：

1. 读需求目录与 `git log`。
2. `ORCA orchestration run-show --id <run_id>`，确认 `objective` 就是 `<req-id>`。
3. 请人确认原主 Agent 会话已退出，再 `ORCA orchestration run-use --id <run_id>` 接管。
4. 查看待办：

```bash
ORCA orchestration task-list   --environment local --run <run_id>
ORCA orchestration worker-list --environment local --run <run_id>
ORCA orchestration gate-list   --run <run_id>
ORCA orchestration inbox       --run <run_id> --pending-questions
```

5. 以 Git 实际提交校正任务状态，再处理待决策事项与就绪任务。
6. 有已完成但未做 `integrate` 检查的实现时，**沿用原派发基线**：从 `.sdd-tmp/briefs/` 中的 Brief 读取；文件不在时，用 `ORCA orchestration task-list --environment local --run <run_id> --full` 查看任务内容。轻量模式自己实现的，取开工前提交 `tasks.md` 的那次提交。都找不到时停下问人，不得用当前提交代替。

## 释放

- 子任务合并后：`ORCA orchestration worker-release --dispatch <dispatch_id>`。审验 Worktree 保留到需求合入。
- 人合入后才删除 Worktree。用命令行删除时加 `--run-hooks`，由钩子清理测试库；不要单独删除 `.env.test`，否则测试库会被遗留。删除前确认其中没有未提交或未推送的改动。
