# 交付、等待 CI 与归档

目录：[生成报告](#生成报告) · [等待 CI](#等待-ci) · [通知人验收](#通知人验收) · [主干前移](#主干前移) · [归档](#归档)

## 生成报告

1. 单独推送 Verified SHA。若要用某次 CI 运行作证据，它必须是该提交的运行。
2. 从审验 Worktree 的 `.sdd-tmp/evidence/` 复制证据到需求目录的 `evidence/`，**不改动内容**。只复制审验报告（含各轮）与 `delivery.md` 引用到的文件，如最终验证日志、关键截图；中间运行、变异与探测的原始日志不复制。
3. 用 [../assets/delivery.md](../assets/delivery.md) 填写报告：
   - 验收矩阵与冻结规格的编号一一对应，**结论与证据照抄审验报告**，不得把“未验证”改成“通过”。
   - 每行至少一项证据：`exit 0`、已提交的 `evidence/` 文件或 CI 链接。
   - PR 只写链接，不写“最新一次运行”，否则每次更新都会触发新的 CI。
   - 实现与审验为同一厂商时，标注 `[同厂商审验]`，并按需填写“需人评审的代码”。
   - 豁免、未执行项、CI 未复验项如实填写；“默认假设”汇总你自己与各 Worker 回报中列出的全部条目。
4. 勾选 `tasks.md` 中已完成的任务，连同报告一起提交，然后检查：

```bash
git fetch origin
node scripts/sdd-check-baseline.mjs <req-id> --phase uat --main origin/main
```

Verified SHA 之后只能修改本需求的 `delivery.md`、`tasks.md` 与 `evidence/`。检查不通过时按提示重新审验或还原，不得手改基线号来通过。脚本会核对 Verified SHA 与审验报告是否一致；报告缺少双基线时退回审验者补写，不要自己补。

## 等待 CI

推送后执行一条阻塞命令。把下面的 `40m` 换成 `sdd.config.json` 的 `ci.waitTimeout`，它须大于 CI 自身的时限；macOS 用 `gtimeout`：

```bash
SHA=$(git rev-parse HEAD)
timeout 40m bash -c '
  until id=$(gh run list --workflow sdd-acceptance.yml --commit "$0" --limit 1 --json databaseId --jq ".[0].databaseId // empty") && [ -n "$id" ]; do sleep 10; done
  gh run watch "$id" --exit-status --interval 30' "$SHA"
echo "exit=$?"
gh pr view --json headRefOid --jq .headRefOid   # 须等于 $SHA，否则对新提交重新等待
```

| 结果 | 处理 |
| :--- | :--- |
| `exit=0`，且 PR 当前提交未变 | 通过 |
| 测试失败 | 按审验打回处理并计数，修复后重新审验 |
| 环境或基础设施异常 | 查明并恢复后重跑，不计数。不得反复重跑碰运气 |
| 超时（`124`）、被取消、找不到运行或结果不明 | 通知人，**不得视为通过** |

- 归档前 `sdd-baseline` 失败是正常的，因此不要等待全部检查。
- `ci.expectedMinutes` 超过你的单条命令时限时，派发一个只执行该命令的等待 Worker，它不得修改文件。
- 同一提交上时过时不过的测试按 `Major` 处理。

## 通知人验收

一条消息说清：需求号与规格版本、PR 链接、启动命令与重点路径，以及需要人确认的豁免、需人评审的代码、默认假设、未执行项与 CI 未复验项。请人核对规格版本是否为其确认过的那一版。

## 主干前移

`--main` 检查报告主干未包含在 Verified SHA 中时，先合入 `origin/main`，再判断：

| 情况 | 处理 |
| :--- | :--- |
| 无冲突，且主干改动不涉及本需求的文件、接口或数据表 | 单独推送合并提交，等其 `sdd-acceptance` 通过，以该提交为新的 Verified SHA，并在矩阵中附该次运行链接。原审验报告不改，脚本凭 `--main` 核对合并内容。“CI 未复验项”仍由审验 Worker 重跑 |
| 有冲突，或涉及上述内容 | 派审验 Worker 复审受影响部分并重跑全量测试，形成新的 Verified SHA 与审验报告 |

拿不准时按第二种处理。更新 `delivery.md`（已归档时为归档目录中的那份）后，重新执行当前阶段的检查。

## 归档

人明确表示验收通过后：

1. 确认主干未前移、PR 当前提交的 `sdd-acceptance` 通过，再执行一次 `--phase uat` 检查。
2. 用 `openspec-archive-change` Skill 归档，或执行 `openspec archive <req-id> --yes`。
3. 新建能力时，补全 `openspec/specs/<能力>/spec.md` 中自动生成的 `Purpose: TBD`。
4. 提交，然后检查并推送：

```bash
git fetch origin
node scripts/sdd-check-baseline.mjs <req-id> --phase merge --main origin/main
```

5. 等 PR 当前提交的 `sdd-acceptance` 与 `sdd-baseline` 都通过。
6. 将 PR 转为可评审，把脚本输出的长期规格差异命令发给人，请其查看后**自行合入**。主干采用 squash 合入时，先为两个基线打标签并推送：`sdd/<req-id>/spec`、`sdd/<req-id>/verified`。
7. 人确认已合入后，按 [orca.md](orca.md) “释放”清理。
