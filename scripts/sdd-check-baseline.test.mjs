// 运行: node --test scripts/sdd-check-baseline.test.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./sdd-check-baseline.mjs', import.meta.url))
const ID = 'req-001-coupon'
const DIR = `openspec/changes/${ID}`
const ARCHIVE = `openspec/changes/archive/2026-12-26-${ID}`
const SPEC_FILE = 'specs/coupon/spec.md'
const SPEC = `## ADDED Requirements

### Requirement: 领取
系统 SHALL 不超发。

#### Scenario: [REQ-001] AC-01 正常领取
- **THEN** 库存变为 0

#### Scenario: [REQ-001] INV-01 并发抢占
- **THEN** 只有一个成功
`
const TAMPERED = SPEC.replace('库存变为 0', '库存不变')
const MATRIX = [
  ['AC-01', '领取', '通过', '`pnpm test a` (exit 0, 3 passed)'],
  ['INV-01', '并发', '通过', '`pnpm test b` (exit code = 0)']
]
const temporary = []

// 清除 CI 变量，避免测试在 CI 中误用真实分支名。
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
delete env.GITHUB_HEAD_REF
delete env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

const proposal = (version = 'v1.0', status = 'frozen', who = '张三 / 2026-12-26 10:00') =>
  `# [REQ-001] 优惠券\n\n- **状态**：${status}\n- **版本**：${version}\n- **确认人 / 确认时间**：${who}\n`

class Repo {
  constructor(options = {}) {
    this.path = mkdtempSync(join(tmpdir(), 'sdd-baseline-'))
    temporary.push(this.path)
    this.git('init', '-q', '-b', 'main')
    this.git('config', 'user.name', 'test')
    this.git('config', 'user.email', 'test@example.com')
    this.write('README.md', 'x')
    this.write('openspec/specs/other/spec.md', '其他能力')
    this.commit('init')
    this.git('checkout', '-q', '-b', `feat/${ID}`)
    this.write(`${DIR}/proposal.md`, options.proposal ?? proposal())
    if (!options.light) this.write(`${DIR}/design.md`, '接口')
    this.write(`${DIR}/${SPEC_FILE}`, options.spec ?? SPEC)
    this.spec = this.commit('freeze')
    this.write(`${DIR}/tasks.md`, 'Run ID')
    this.write('src/app.js', 'code')
    this.verified = this.commit('implement and verify')
  }
  git(...args) {
    return execFileSync('git', args, { cwd: this.path, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }
  write(path, text) {
    mkdirSync(dirname(join(this.path, path)), { recursive: true })
    writeFileSync(join(this.path, path), text)
  }
  read(path) {
    return readFileSync(join(this.path, path), 'utf8')
  }
  commit(message) {
    this.git('add', '-A')
    this.git('commit', '-q', '-m', message)
    return this.git('rev-parse', 'HEAD')
  }
  // 审验报告默认与交付报告一致；report 为 false 时保留已有报告，模拟主 Agent 自行更新 Verified SHA。
  deliver(dir = DIR, rows = MATRIX, report = true) {
    if (report) this.report(this.verified, this.spec, dir)
    this.write(
      `${dir}/delivery.md`,
      `- **代码审验基线（Verified SHA）**：\`${this.verified}\`\n- **业务规格基线（Spec SHA）**：\`${this.spec}\`（Spec 版本 \`v1.0\`）\n\n| 编号 | 摘要 | 状态 | 验证证据 |\n| :--- | :--- | :--- | :--- |\n${rows.map((row) => `| ${row.join(' | ')} |`).join('\n')}\n`
    )
    return this.commit('delivery')
  }
  report(verified, spec = this.spec, dir = DIR, name = 'report.md') {
    this.write(`${dir}/evidence/${name}`, `# 审验报告\n\n- **Verified SHA**：\`${verified}\`（候选提交加验收测试）\n- **Spec SHA**：\`${spec}\`\n`)
  }
  mergeMain() {
    this.git('merge', '-q', '--no-edit', 'main')
    this.verified = this.git('rev-parse', 'HEAD')
  }
  archive() {
    mkdirSync(join(this.path, dirname(ARCHIVE)), { recursive: true })
    renameSync(join(this.path, DIR), join(this.path, ARCHIVE))
    this.write('openspec/specs/coupon/spec.md', '## Purpose\n\n领券\n\nAC-01')
    return this.commit('archive')
  }
  advanceMain(path = 'src/main.js') {
    this.git('checkout', '-q', 'main')
    this.write(path, 'main change')
    this.commit('main moves')
    this.git('checkout', '-q', `feat/${ID}`)
  }
  check(...args) {
    const result = spawnSync(process.execPath, [SCRIPT, '--json', ...args], { cwd: this.path, env, encoding: 'utf8' })
    const output = JSON.parse(result.stdout)
    return { code: result.status, failed: (output.checks ?? []).filter((c) => !c.ok).map((c) => c.id), output }
  }
}

function expect(result, code, failed = []) {
  assert.deepEqual({ code: result.code, failed: result.failed }, { code, failed }, JSON.stringify(result.output, null, 2))
}

test('正常交付通过，且可从分支名推断需求号', () => {
  const repo = new Repo()
  repo.write(`${DIR}/evidence/截图 1.png`, 'png')
  repo.deliver()
  expect(repo.check(ID, '--phase', 'uat', '--main', 'main'), 0)
  expect(repo.check('--phase', 'uat'), 0)
})

test('轻量模式没有 design.md 也能通过两个阶段', () => {
  const repo = new Repo({ light: true })
  repo.deliver()
  expect(repo.check(ID, '--phase', 'uat'), 0)
  repo.archive()
  expect(repo.check(ID, '--phase', 'merge'), 0)
})

test('审验后修改 AC 会失败', () => {
  const repo = new Repo()
  repo.deliver()
  repo.write(`${DIR}/${SPEC_FILE}`, TAMPERED)
  repo.commit('tamper')
  expect(repo.check(ID, '--phase', 'uat'), 1, ['2', '3'])
})

test('冻结后、审验前悄悄修改 AC 会失败', () => {
  const repo = new Repo()
  repo.write(`${DIR}/${SPEC_FILE}`, TAMPERED)
  repo.verified = repo.commit('tamper before verify')
  repo.deliver()
  expect(repo.check(ID, '--phase', 'uat'), 1, ['2'])
})

test('新增一个未冻结的 design.md 会失败', () => {
  const repo = new Repo({ light: true })
  repo.write(`${DIR}/design.md`, '新契约')
  repo.verified = repo.commit('add design')
  repo.deliver()
  expect(repo.check(ID, '--phase', 'uat'), 1, ['2'])
})

test('审验后重新冻结会失败，重新审验后恢复', () => {
  const repo = new Repo()
  repo.write(`${DIR}/proposal.md`, proposal('v1.1'))
  repo.spec = repo.commit('refreeze')
  repo.deliver()
  expect(repo.check(ID, '--phase', 'uat'), 1, ['1', '3'])
  repo.verified = repo.git('rev-parse', 'HEAD')
  repo.deliver()
  expect(repo.check(ID, '--phase', 'uat'), 0)
})

for (const [name, path] of [
  ['业务代码', 'src/app.js'],
  ['长期规格', 'openspec/specs/other/spec.md'],
  ['其他需求', 'openspec/changes/req-002-x/proposal.md'],
  ['名称相近的文件', `${DIR}/delivery.md.js`],
  ['中文文件名', 'src/支付.js']
]) {
  test(`审验后改动${name}会失败`, () => {
    const repo = new Repo()
    repo.deliver()
    repo.write(path, 'changed')
    repo.commit('change')
    const result = repo.check(ID, '--phase', 'uat')
    expect(result, 1, ['3'])
    assert.deepEqual(result.output.checks.find((c) => c.id === '3').problems, [path])
  })
}

test('把代码改名移入 evidence 不能绕过检查', () => {
  const repo = new Repo()
  repo.deliver()
  repo.write(`${DIR}/evidence/app.js`, repo.read('src/app.js'))
  rmSync(join(repo.path, 'src/app.js'))
  repo.commit('move')
  expect(repo.check(ID, '--phase', 'uat'), 1, ['3'])
})

test('未冻结或未填写确认人会失败', () => {
  for (const text of [proposal('v1.0', 'draft'), proposal('v1.0', 'draft | frozen'), proposal('v1.0', 'frozen', '<姓名> / <YYYY-MM-DD HH:mm>'), proposal('v1.0', 'frozen', '')]) {
    const repo = new Repo({ proposal: text })
    repo.deliver()
    expect(repo.check(ID, '--phase', 'uat'), 1, ['frozen'])
  }
})

test('未提交的改动会失败', () => {
  const repo = new Repo()
  repo.deliver()
  repo.write(`${DIR}/${SPEC_FILE}`, TAMPERED)
  expect(repo.check(ID, '--phase', 'uat'), 1, ['phase'])
})

test('参数与 delivery.md 不一致会失败', () => {
  const repo = new Repo()
  const head = repo.deliver()
  expect(repo.check(ID, '--phase', 'uat', '--verified', head), 1, ['phase'])
})

test('不在当前分支上的 Verified SHA 会失败', () => {
  const repo = new Repo()
  repo.git('checkout', '-q', '-b', 'elsewhere')
  repo.write('src/app.js', 'other')
  repo.verified = repo.commit('elsewhere')
  repo.git('checkout', '-q', `feat/${ID}`)
  repo.deliver()
  assert.ok(repo.check(ID, '--phase', 'uat').failed.includes('1'))
})

test('主干前移会失败', () => {
  const repo = new Repo()
  repo.deliver()
  repo.advanceMain()
  expect(repo.check(ID, '--phase', 'uat', '--main', 'main'), 1, ['main'])
})

test('正常归档通过合入检查', () => {
  const repo = new Repo()
  repo.deliver()
  repo.archive()
  expect(repo.check(ID, '--phase', 'merge', '--main', 'main'), 0)
})

test('阶段用错会失败', () => {
  const repo = new Repo()
  repo.deliver()
  expect(repo.check(ID, '--phase', 'merge'), 1, ['phase'])
  repo.archive()
  expect(repo.check(ID, '--phase', 'uat'), 1, ['phase'])
})

test('归档时或归档后篡改规格会失败', () => {
  const repo = new Repo()
  repo.deliver()
  repo.archive()
  repo.write(`${ARCHIVE}/${SPEC_FILE}`, TAMPERED)
  repo.commit('tamper')
  expect(repo.check(ID, '--phase', 'merge'), 1, ['4'])
})

test('归档后改动代码或其他能力会失败', () => {
  for (const path of ['src/app.js', 'openspec/specs/other/spec.md', 'openspec/specs/coupon/extra.js']) {
    const repo = new Repo()
    repo.deliver()
    repo.archive()
    repo.write(path, 'changed')
    repo.commit('change')
    expect(repo.check(ID, '--phase', 'merge'), 1, ['5'])
  }
})

test('审验后、归档前改动代码，归档后仍能发现', () => {
  const repo = new Repo()
  repo.deliver()
  repo.write('src/app.js', 'changed')
  repo.commit('change')
  repo.archive()
  expect(repo.check(ID, '--phase', 'merge'), 1, ['3'])
})

test('归档后主干前移：合入并重新验证后通过，期间改动其他规格会失败', () => {
  const repo = new Repo()
  repo.deliver()
  repo.archive()
  repo.advanceMain('openspec/specs/third/spec.md')
  repo.git('merge', '-q', '--no-edit', 'main')
  assert.equal(repo.check(ID, '--phase', 'merge', '--main', 'main').code, 1)
  repo.verified = repo.git('rev-parse', 'HEAD')
  repo.deliver(ARCHIVE)
  expect(repo.check(ID, '--phase', 'merge', '--main', 'main'), 0)

  repo.write('openspec/specs/other/spec.md', 'changed')
  repo.verified = repo.commit('foreign spec')
  repo.deliver(ARCHIVE)
  expect(repo.check(ID, '--phase', 'merge', '--main', 'main'), 1, ['openspec'])
})

test('审验后改动代码，再把 Verified SHA 改成新提交会失败', () => {
  const repo = new Repo()
  repo.deliver()
  repo.write('src/app.js', 'changed')
  repo.verified = repo.commit('change after verify')
  repo.deliver(DIR, MATRIX, false)
  expect(repo.check(ID, '--phase', 'uat', '--main', 'main'), 1, ['report'])
  expect(repo.check(ID, '--phase', 'uat'), 1, ['report'])
  repo.archive()
  expect(repo.check(ID, '--phase', 'merge', '--main', 'main'), 1, ['report'])
})

test('没有审验报告，或报告未写明双基线、对应旧规格、写有多个基线时会失败', () => {
  const none = new Repo()
  none.deliver(DIR, MATRIX, false)
  expect(none.check(ID, '--phase', 'uat'), 1, ['report'])

  const spec = '- **Spec SHA**：'
  for (const text of [
    (r) => `结论 PASS，Verified SHA 是 ${r.verified}`,
    (r) => `- **Verified SHA**：\`${r.verified}\`\n`,
    (r) => `- **Verified SHA**：\`${r.verified}\`\n${spec}\`${r.git('rev-parse', 'main')}\`\n`,
    (r) => `- **Verified SHA**：\`${r.verified}\`\n- **Verified SHA**：\`${r.spec}\`\n${spec}\`${r.spec}\`\n`
  ]) {
    const repo = new Repo()
    repo.write(`${DIR}/evidence/report.md`, text(repo))
    repo.deliver(DIR, MATRIX, false)
    expect(repo.check(ID, '--phase', 'uat'), 1, ['report'])
  }
})

test('审验报告：文件名不限，可有多轮，SHA 可用缩写', () => {
  const repo = new Repo()
  repo.report(repo.spec, repo.spec, DIR, 'round-1.md')
  repo.write(`${DIR}/evidence/第 2 轮/结论.md`, `## 双基线\r\n- Verified SHA：\`${repo.verified.slice(0, 10)}\`\r\n- Spec SHA: \`${repo.spec.slice(0, 10)}\`\r\n`)
  repo.deliver(DIR, MATRIX, false)
  expect(repo.check(ID, '--phase', 'uat'), 0)
})

test('只合入互不影响的主干改动时，可沿用原审验报告', () => {
  const repo = new Repo()
  repo.deliver()
  repo.advanceMain()
  repo.mergeMain()
  repo.deliver(DIR, MATRIX, false)
  expect(repo.check(ID, '--phase', 'uat', '--main', 'main'), 0)
  expect(repo.check(ID, '--phase', 'uat'), 2) // 不知道主干是哪个，无法判断合并来源
  repo.archive()
  repo.advanceMain('src/more.js')
  repo.mergeMain()
  repo.deliver(ARCHIVE, MATRIX, false)
  expect(repo.check(ID, '--phase', 'merge', '--main', 'main'), 0)
})

test('合入主干时夹带改动、丢弃主干改动、改到同一文件或来源不是主干会失败', () => {
  const attempt = (prepare) => {
    const repo = new Repo()
    repo.deliver()
    prepare(repo)
    repo.verified = repo.git('rev-parse', 'HEAD')
    repo.deliver(DIR, MATRIX, false)
    return repo.check(ID, '--phase', 'uat', '--main', 'main')
  }
  const amend = (repo) => {
    repo.git('add', '-A')
    repo.git('commit', '-q', '--amend', '--no-edit')
  }
  expect(attempt((repo) => {
    repo.advanceMain()
    repo.mergeMain()
    repo.write('src/app.js', 'smuggled')
    amend(repo)
  }), 1, ['report'])
  expect(attempt((repo) => {
    repo.advanceMain()
    repo.git('merge', '-q', '-s', 'ours', '--no-edit', 'main')
  }), 1, ['report'])
  expect(attempt((repo) => {
    repo.advanceMain('src/app.js')
    repo.git('merge', '-q', '-X', 'ours', '--no-edit', 'main')
  }), 1, ['report'])
  expect(attempt((repo) => {
    repo.git('checkout', '-q', '-b', 'other', 'main')
    repo.write('src/other.js', 'x')
    repo.commit('other')
    repo.git('checkout', '-q', `feat/${ID}`)
    repo.git('merge', '-q', '--no-edit', 'other')
  }), 1, ['report'])
})

// 只替换第一行矩阵，返回该交付报告的检查结果。
function withRow(row, prepare) {
  const repo = new Repo()
  prepare?.(repo)
  repo.deliver(DIR, [row, MATRIX[1]])
  return repo.check(ID, '--phase', 'uat')
}

test('矩阵遗漏、多余、重复或无法识别的编号会失败', () => {
  for (const rows of [
    [MATRIX[0]],
    [],
    [...MATRIX, ['AC-09', 'x', '通过', 'exit 0']],
    [...MATRIX, MATRIX[0]],
    [...MATRIX, ['A1', 'x', '通过', 'exit 0']]
  ]) {
    const repo = new Repo()
    repo.deliver(DIR, rows)
    expect(repo.check(ID, '--phase', 'uat'), 1, ['matrix'])
  }
})

test('状态不是“通过”会失败', () => {
  for (const status of ['未验证', '失败', '', '有条件通过', '通过/失败']) {
    expect(withRow(['AC-01', 'x', status, 'exit 0']), 1, ['status'])
  }
})

test('证据为空、占位、退出码非 0 或文件缺失会失败', () => {
  for (const evidence of ['', '已人工确认', '`<测试命令>` exit 0', 'exit 1', 'exit 0，重跑 exit 1', '`evidence/none.png`', 'evidence/../proposal.md', '`evidence/`']) {
    expect(withRow(['AC-01', 'x', '通过', evidence]), 1, ['evidence'])
  }
  expect(withRow(['AC-01', 'x', '通过', '`evidence/空.png`'], (r) => r.write(`${DIR}/evidence/空.png`, '')), 1, ['evidence'])
})

test('有效证据：退出码、含空格的文件、CI 链接、加粗编号', () => {
  for (const evidence of ['截图 `evidence/截图 1.png`，Console 0 error', '见 evidence/a.png，正常', '[CI](https://ci.example.com/1)', '`a \\| b` exit 0']) {
    expect(withRow(['**AC-01**', 'x', '通过', evidence], (r) => {
      r.write(`${DIR}/evidence/截图 1.png`, 'png')
      r.write(`${DIR}/evidence/a.png`, 'png')
    }), 0)
  }
})

test('归档后证据文件仍按归档目录查找', () => {
  const repo = new Repo()
  repo.write(`${DIR}/evidence/a.png`, 'png')
  repo.deliver(DIR, [['AC-01', 'x', '通过', '`evidence/a.png`'], MATRIX[1]])
  repo.archive()
  expect(repo.check(ID, '--phase', 'merge'), 0)
})

test('冻结规格的场景没有编号或编号重复会失败', () => {
  for (const extra of ['#### Scenario: 没有编号\n', '#### Scenario: AC-02 缺需求号\n', '#### Scenario: [REQ-001] AC-01 重复\n']) {
    const repo = new Repo({ spec: `${SPEC}\n${extra}` })
    repo.deliver()
    expect(repo.check(ID, '--phase', 'uat'), 1, ['matrix'])
  }
})

test('修改旧规则时，其他需求的同名编号须单独列出', () => {
  const spec = `${SPEC}\n#### Scenario: [REQ-000] AC-01 旧行为\n- **THEN** 不变\n`
  const repo = new Repo({ spec })
  repo.deliver()
  expect(repo.check(ID, '--phase', 'uat'), 1, ['matrix'])
  repo.deliver(DIR, [...MATRIX, ['[REQ-000] AC-01', '旧行为', '通过', 'exit 0']])
  expect(repo.check(ID, '--phase', 'uat'), 0)
})

test('integrate：实现者改动验收测试或规格会失败', () => {
  const repo = new Repo()
  repo.write('tests/acceptance/a.test.js', 'strict')
  const base = repo.commit('acceptance tests')
  for (const [path, code] of [['src/app.js', 0], ['tests/unit/a.test.js', 0], ['tests/acceptance/a.test.js', 1], ['tests/acceptance/new.js', 1], [`${DIR}/${SPEC_FILE}`, 1]]) {
    repo.git('checkout', '-q', '-B', `feat/${ID}-be`, base)
    repo.write(path, 'changed')
    repo.commit('impl')
    repo.git('checkout', '-q', `feat/${ID}`)
    expect(repo.check('--phase', 'integrate', '--base', base, '--head', `feat/${ID}-be`), code, code ? ['readonly'] : [])
  }
  repo.git('checkout', '-q', '-B', `feat/${ID}-be`, base)
  repo.git('mv', 'tests/acceptance/a.test.js', 'tests/moved.js')
  repo.commit('move away')
  expect(repo.check('--phase', 'integrate', '--base', base), 1, ['readonly'])
  expect(repo.check('--phase', 'integrate', '--base', base, '--head', 'main'), 1, ['base', 'readonly'])
  expect(repo.check('--phase', 'integrate'), 2)
  expect(repo.check('--phase', 'integrate', '--base', 'main'), 2)
})

test('integrate：保护 Android 原生验收测试，不影响其他测试代码', () => {
  const repo = new Repo()
  const base = repo.git('rev-parse', 'HEAD')
  const cases = [
    ['app/src/androidTest/java/com/x/acceptance/CouponTest.kt', 1],
    ['src/androidTestDebug/kotlin/acceptance/A.kt', 1],
    ['app/src/androidTest/java/com/x/CouponTest.kt', 0],
    ['app/src/test/java/com/x/acceptance/UnitTest.kt', 0],
    ['app/src/main/java/com/x/acceptance/Screen.kt', 0]
  ]
  for (const [path, code] of cases) {
    repo.git('checkout', '-q', '-B', 'work', base)
    repo.write(path, 'changed')
    repo.commit('impl')
    expect(repo.check('--phase', 'integrate', '--base', base), code, code ? ['readonly'] : [])
  }
})

test('integrate：直写需求分支时同样拦截，返工以审验者的失败测试为新基线', () => {
  const repo = new Repo()
  const head = `feat/${ID}`
  repo.write('tests/acceptance/old.test.js', 'strict')
  const first = repo.commit('dispatch base')
  repo.write('tests/acceptance/old.test.js', 'relaxed')
  repo.verified = repo.commit('implement and relax')
  repo.deliver()
  expect(repo.check(ID, '--phase', 'uat'), 0) // uat 看不出是谁改的，因此不能省略 integrate
  expect(repo.check('--phase', 'integrate', '--base', first, '--head', repo.verified), 1, ['readonly'])

  repo.git('reset', '-q', '--hard', first)
  repo.write('tests/acceptance/new.test.js', 'failing case from verifier')
  const rework = repo.commit('verifier tests')
  repo.write('src/app.js', 'fixed')
  repo.commit('fix')
  expect(repo.check('--phase', 'integrate', '--base', rework, '--head', head), 0)
  expect(repo.check('--phase', 'integrate', '--base', first, '--head', head), 1, ['readonly'])
})

test('参数或环境错误返回 2，不会放行', () => {
  const repo = new Repo()
  expect(repo.check(ID, '--phase', 'uat'), 2) // 没有 delivery.md，也未传 SHA
  repo.deliver()
  expect(repo.check(ID), 2)
  expect(repo.check('req-404', '--phase', 'uat'), 2)
  expect(repo.check('../x', '--phase', 'uat'), 2)
  expect(repo.check(ID, '--phase', 'uat', '--verified', 'main'), 2)
  expect(repo.check(ID, '--phase', 'uat', '--verified', 'deadbeef'), 2)
  expect(repo.check(ID, '--phase', 'uat', '--main', 'origin/none'), 2)
  repo.git('checkout', '-q', 'main')
  expect(repo.check('--phase', 'uat'), 2)
})

test('浅克隆返回 2 并提示拉取完整历史', () => {
  const repo = new Repo()
  repo.deliver()
  const clone = mkdtempSync(join(tmpdir(), 'sdd-shallow-'))
  temporary.push(clone)
  repo.git('clone', '-q', '--depth', '1', `file://${repo.path}`, clone)
  const result = spawnSync(process.execPath, [SCRIPT, ID, '--phase', 'uat', '--json'], { cwd: clone, env, encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stdout, /浅克隆/)
})
