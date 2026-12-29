// 运行: node --test scripts/sdd-status.test.mjs
// 假 Orca 的返回结构取自 Orca 源码（2026-12-26 主干）；真实环境仍须在“第零步”中验证。
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./sdd-status.mjs', import.meta.url))
const ID = 'req-001-coupon'
const RUN = 'run_aaaaaaaaaaaa'
const temporary = []
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
delete env.SDD_ORCA

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

const FAKE = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2)
fs.appendFileSync(path.join(__dirname, 'calls.log'), JSON.stringify(args) + '\\n')
const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'data.json'), 'utf8'))
const flag = (name) => { const i = args.indexOf('--' + name); return i < 0 ? undefined : args[i + 1] }
const send = (value) => { console.log(JSON.stringify(value)); process.exit(value.ok ? 0 : 1) }
const command = args[1]
if (data.fail && (data.fail === command || data.fail === 'all')) send({ ok: false, error: { code: 'runtime_unavailable', message: 'Orca is not running' } })
if (data.garbage === command) { console.log('not json'); process.exit(0) }
if (command === 'run-list') {
  const at = Number(flag('cursor') ?? 0), size = data.pageSize ?? 100
  send({ ok: true, result: { runs: data.runs.slice(at, at + size), nextCursor: at + size < data.runs.length ? String(at + size) : undefined } })
}
if (command === 'dispatch-show') send({ ok: true, result: { dispatch: data.dispatches?.[flag('task')] ?? null } })
const run = data.byRun[flag('run')]
if (!run) send({ ok: false, error: { code: 'run_not_found', message: 'Run was not found.' } })
if (command === 'task-list') send({ id: 'x', ok: true, result: { tasks: run.tasks ?? [], count: 0 }, _meta: { runtimeId: 'r' } })
if (command === 'gate-list') send({ ok: true, result: { gates: run.gates ?? [], runId: flag('run') } })
if (command === 'inbox') send({ ok: true, result: { messages: run.questions ?? [] } })
if (command === 'worker-list') send({ ok: true, result: { workers: run.workers ?? [], scope: { source: 'flag' } } })
send({ ok: false, error: { code: 'invalid', message: 'unexpected ' + command } })
`

const proposal = (status = 'frozen') => `# [REQ-001] 券\n\n- **状态**：${status}\n- **版本**：v1.0\n- **确认人 / 确认时间**：张三 / 2026-12-26 10:00\n`
const SPEC = '## ADDED Requirements\n\n### Requirement: 领取\n系统 SHALL 不超发。\n\n#### Scenario: [REQ-001] AC-01 领取\n- **THEN** ok\n'
const minutesAgo = (n) => new Date(Date.now() - n * 60_000).toISOString().slice(0, 19).replace('T', ' ')

class Repo {
  constructor() {
    this.path = mkdtempSync(join(tmpdir(), 'sdd-status-'))
    this.bin = mkdtempSync(join(tmpdir(), 'sdd-orca-'))
    temporary.push(this.path, this.bin)
    this.orca = join(this.bin, 'orca-ide')
    writeFileSync(this.orca, FAKE)
    chmodSync(this.orca, 0o755)
    this.data({ runs: [], byRun: {} })
    this.git('init', '-q', '-b', 'main')
    this.git('config', 'user.name', 'test')
    this.git('config', 'user.email', 'test@example.com')
    this.write('README.md', 'x')
    this.commit('init')
  }
  git(...args) {
    return execFileSync('git', args, { cwd: this.path, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }
  write(path, text) {
    mkdirSync(dirname(join(this.path, path)), { recursive: true })
    writeFileSync(join(this.path, path), text)
  }
  commit(message) {
    this.git('add', '-A')
    this.git('commit', '-q', '-m', message)
    return this.git('rev-parse', 'HEAD')
  }
  data(value) {
    writeFileSync(join(this.bin, 'data.json'), JSON.stringify(value))
  }
  calls() {
    const path = join(this.bin, 'calls.log')
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
  }
  requirement(id = ID, { status = 'frozen', run = RUN } = {}) {
    this.git('checkout', '-q', '-b', `feat/${id}`, 'main')
    this.write(`openspec/changes/${id}/proposal.md`, proposal(status))
    this.write(`openspec/changes/${id}/specs/coupon/spec.md`, SPEC)
    const spec = this.commit('freeze')
    if (run) this.write(`openspec/changes/${id}/tasks.md`, `- **Run ID**：\`${run}\`\n`)
    this.write('src/app.js', id)
    return { spec, verified: this.commit('implement') }
  }
  deliver({ spec, verified }, id = ID) {
    this.write(`openspec/changes/${id}/evidence/report.md`, `- **Verified SHA**：\`${verified}\`\n- **Spec SHA**：\`${spec}\`\n`)
    this.write(
      `openspec/changes/${id}/delivery.md`,
      `- **代码审验基线（Verified SHA）**：\`${verified}\`\n- **业务规格基线（Spec SHA）**：\`${spec}\`\n\n| 编号 | 摘要 | 状态 | 证据 |\n| --- | --- | --- | --- |\n| AC-01 | 领取 | 通过 | exit 0 |\n`
    )
    return this.commit('delivery')
  }
  raw(...args) {
    return spawnSync(process.execPath, [SCRIPT, '--orca', this.orca, ...args], { cwd: this.path, env, encoding: 'utf8' })
  }
  status(...args) {
    const result = this.raw('--json', ...args)
    return { code: result.status, ...JSON.parse(result.stdout) }
  }
}

const withRun = (run, extra = {}) => ({ runs: [{ id: RUN, objective: ID }], byRun: { [RUN]: run }, ...extra })
const task = (id, status, extra = {}) => ({ id, status, task_title: `任务 ${id}`, spec: '- **预期时长**：<60> 分钟', ...extra })

test('没有需求时正常结束', () => {
  const repo = new Repo()
  assert.match(repo.raw().stdout, /没有进行中的需求/)
  assert.equal(repo.status().code, 0)
})

test('区分澄清中、已冻结未派发与异步推进中', () => {
  const repo = new Repo()
  repo.requirement('req-001-a', { status: 'draft', run: null })
  repo.requirement('req-002-b', { run: null })
  repo.requirement('req-003-c')
  repo.data({ runs: [], byRun: { [RUN]: { tasks: [task('task_1', 'completed')] } } })
  const result = repo.status()
  assert.equal(result.code, 0)
  assert.deepEqual(result.items.map((item) => item.state), ['澄清中', '已冻结，未派发', '异步推进中'])
  assert.deepEqual(result.summary, { progressing: 1, workers: 0 })
})

test('统计门禁、提问、就绪、超时与失联', () => {
  const repo = new Repo()
  repo.requirement()
  repo.data(withRun(
    {
      tasks: [
        task('task_1', 'ready'),
        task('task_2', 'dispatched', { dispatch_id: 'ctx_2' }),
        task('task_3', 'dispatched', { dispatch_id: 'ctx_3' }),
        task('task_4', 'blocked')
      ],
      gates: [{ id: 'gate_1', taskId: 'task_4', status: 'pending', question: '库存是否可超卖？' }],
      questions: [{ id: 'msg_1', type: 'question', from: 'ctx_9', body: '用哪个币种？', questionStatus: 'pending' }],
      workers: [{ dispatchId: 'ctx_3', taskId: 'task_3', state: 'running', attention: ['unverifiable'] }]
    },
    { dispatches: { task_2: { id: 'ctx_2', dispatched_at: minutesAgo(61) }, task_3: { id: 'ctx_3', dispatched_at: minutesAgo(30) } } }
  ))
  const { code, items, summary } = repo.status()
  assert.equal(code, 0)
  assert.equal(items[0].state, '待决策')
  assert.equal(items[0].run.decisions.length, 2)
  assert.deepEqual(items[0].run.ready, ['任务 task_1'])
  assert.deepEqual(items[0].run.overdue, ['任务 task_2：已运行 61 分钟，预期 60 分钟'])
  assert.equal(items[0].run.lost.length, 1)
  assert.equal(summary.workers, 2)
  const text = repo.raw().stdout
  assert.match(text, /库存是否可超卖？/)
  assert.match(text, /勿直接重派/)
})

test('提示已退出但未结束的 Worker 和失败任务，忽略已完成任务的旧 Worker', () => {
  const repo = new Repo()
  repo.requirement()
  repo.data(withRun(
    {
      tasks: [task('task_1', 'dispatched', { dispatch_id: 'ctx_1' }), task('task_2', 'completed'), task('task_3', 'failed')],
      workers: [
        { dispatchId: 'ctx_0', taskId: 'task_1', liveness: 'exited' },
        { dispatchId: 'ctx_1', taskId: 'task_1', liveness: 'exited' },
        { dispatchId: 'ctx_2', taskId: 'task_2', liveness: 'unverifiable', attention: ['unverifiable'] }
      ]
    },
    { dispatches: { task_1: { dispatched_at: minutesAgo(1) } } }
  ))
  const [item] = repo.status().items
  assert.deepEqual(item.run.lost, ['任务 task_1（ctx_1） 进程已退出但任务未结束'])
  assert.deepEqual(item.notes, ['任务失败：任务 task_3'])
})

// 数据形状取自真实 Orca 1.4.323：Worker 启动的几秒内 liveness 即为 unverifiable。
test('正在启动的 Worker 不算失联，启动结果不明的仍要提示', () => {
  const repo = new Repo()
  repo.requirement()
  for (const [state, count] of [['starting', 0], ['start_unknown', 1], ['running', 1]]) {
    repo.data(withRun(
      {
        tasks: [task('task_1', 'dispatched', { dispatch_id: 'ctx_1' })],
        workers: [{ dispatchId: 'ctx_1', taskId: 'task_1', state, liveness: 'unverifiable', attention: ['unverifiable'] }]
      },
      { dispatches: { task_1: { dispatched_at: minutesAgo(0) } } }
    ))
    assert.equal(repo.status().items[0].run.lost.length, count, state)
  }
})

test('没有写预期时长时按 90 分钟判断', () => {
  const repo = new Repo()
  repo.requirement()
  const tasks = [task('task_1', 'dispatched', { spec: '无', dispatch_id: 'ctx_1' })]
  for (const [elapsed, count] of [[89, 0], [92, 1]]) {
    repo.data(withRun({ tasks }, { dispatches: { task_1: { dispatched_at: minutesAgo(elapsed) } } }))
    assert.equal(repo.status().items[0].run.overdue.length, count)
  }
})

test('同一提问不重复计数，等待期间不算超时', () => {
  const repo = new Repo()
  repo.requirement()
  repo.data(withRun(
    {
      tasks: [task('task_1', 'dispatched', { dispatch_id: 'ctx_1' }), task('task_2', 'dispatched', { dispatch_id: 'ctx_2' })],
      questions: [{ id: 'msg_1', from: 'ctx_1', body: '?' }],
      workers: [
        { dispatchId: 'ctx_1', taskId: 'task_1', attention: ['guidance'] },
        { dispatchId: 'ctx_2', taskId: 'task_2', attention: ['approval'] }
      ]
    },
    { dispatches: { task_1: { dispatched_at: minutesAgo(500) }, task_2: { dispatched_at: minutesAgo(500) } } }
  ))
  const { run } = repo.status().items[0]
  assert.equal(run.decisions.length, 2)
  assert.match(run.decisions[1], /权限批准/)
  assert.deepEqual(run.overdue, [])
})

test('Orca 不可用时显示 ? 而不是 0，退出码为 2', () => {
  const repo = new Repo()
  repo.requirement()
  for (const data of [{ fail: 'all' }, { garbage: 'run-list' }]) {
    repo.data({ ...withRun({}), ...data })
    const result = repo.status()
    assert.equal(result.code, 2)
    assert.equal(result.items[0].state, '未知')
    const row = repo.raw().stdout.split('\n').find((line) => line.startsWith(ID))
    assert.match(row, /未知\s+\?\s+\?\s+\?\s+\?/)
  }
  const missing = spawnSync(process.execPath, [SCRIPT, '--orca', '/nonexistent/orca-ide'], { cwd: repo.path, env, encoding: 'utf8' })
  assert.equal(missing.status, 2)
  assert.match(missing.stdout, /找不到命令/)
})

test('单个 Run 读取失败不影响其他需求', () => {
  const repo = new Repo()
  repo.requirement('req-001-a', { run: 'run_bbbbbbbbbbbb' })
  repo.requirement('req-002-b')
  repo.data({ runs: [], byRun: { [RUN]: { tasks: [task('task_1', 'ready')] } } })
  const result = repo.status()
  assert.equal(result.code, 2)
  assert.deepEqual(result.items.map((item) => item.state), ['未知', '异步推进中'])
})

test('未记录 Run ID 时按名称匹配，并能翻页', () => {
  const repo = new Repo()
  repo.requirement(ID, { run: null })
  repo.data({ ...withRun({ tasks: [task('task_1', 'ready')] }), runs: [{ id: 'run_1', objective: '无关' }, { id: 'run_2', objective: `${ID}-be` }, { id: RUN, objective: ID }], pageSize: 1 })
  const [item] = repo.status().items
  assert.deepEqual(item.runIds, [RUN])
  assert.match(item.notes[0], /未记录 Run ID/)
})

test('交付通过基线检查才显示待验收', () => {
  const repo = new Repo()
  const shas = repo.requirement()
  repo.data(withRun({ tasks: [task('task_1', 'completed')] }))
  repo.deliver(shas)
  repo.git('checkout', '-q', 'main')
  assert.deepEqual(repo.status().items.map((item) => [item.state, item.readyForAcceptance]), [['待人工验收', true]])

  repo.git('checkout', '-q', `feat/${ID}`)
  repo.write('src/app.js', 'changed after verification')
  repo.commit('change')
  const [item] = repo.status().items
  assert.deepEqual([item.state, item.readyForAcceptance], ['异步推进中', false])
  assert.match(item.notes[0], /未通过基线检查/)
})

test('归档后待合入；合入后默认隐藏', () => {
  const repo = new Repo()
  repo.requirement()
  mkdirSync(join(repo.path, 'openspec/changes/archive'), { recursive: true })
  renameSync(join(repo.path, `openspec/changes/${ID}`), join(repo.path, `openspec/changes/archive/2026-12-26-${ID}`))
  repo.commit('archive')
  assert.equal(repo.status().items[0].state, '已归档，待合入')
  repo.git('checkout', '-q', 'main')
  repo.git('merge', '-q', '--ff-only', `feat/${ID}`)
  assert.equal(repo.status().items.length, 0)
  assert.equal(repo.status('--all').items[0].state, '已合入')
})

test('忽略子分支与无关分支，读取其他 Worktree 中未提交的 Run ID', () => {
  const repo = new Repo()
  repo.requirement(ID, { run: null })
  for (const suffix of ['be', 'fe', 'verify']) repo.git('branch', `feat/${ID}-${suffix}`)
  repo.git('branch', 'feat/unrelated', 'main')
  repo.git('checkout', '-q', 'main')
  const checkout = join(repo.bin, 'worktree 1')
  repo.git('worktree', 'add', '-q', checkout, `feat/${ID}`)
  writeFileSync(join(checkout, `openspec/changes/${ID}/tasks.md`), `Run ID: ${RUN}`)
  repo.data({ runs: [], byRun: { [RUN]: { tasks: [task('task_1', 'ready')] } } })
  assert.deepEqual(repo.status().items.map((item) => [item.reqId, item.runIds]), [[ID, [RUN]]])
})

test('超过并发上限时提示', () => {
  const repo = new Repo()
  const byRun = {}
  const dispatches = {}
  for (const n of [1, 2, 3, 4]) {
    const run = `run_${String(n).repeat(12)}`
    repo.requirement(`req-00${n}-x`, { run })
    byRun[run] = { tasks: [1, 2, 3].slice(0, n === 1 ? 3 : 1).map((i) => task(`task_${n}${i}`, 'dispatched')) }
    for (const item of byRun[run].tasks) dispatches[item.id] = { dispatched_at: minutesAgo(1) }
  }
  repo.data({ runs: [], byRun, dispatches })
  const result = repo.status()
  assert.match(result.items[0].notes[0], /超过上限 2/)
  assert.match(result.warnings[0], /4 个需求，超过上限 3/)
})

test('只调用查询命令，且始终指定本机环境', () => {
  const repo = new Repo()
  repo.requirement()
  repo.data(withRun({ tasks: [task('task_1', 'dispatched')] }, { dispatches: { task_1: { dispatched_at: minutesAgo(1) } } }))
  repo.status()
  const allowed = new Set(['run-list', 'task-list', 'gate-list', 'inbox', 'worker-list', 'dispatch-show'])
  const calls = repo.calls()
  assert.deepEqual(new Set(calls.map((args) => args[1])), allowed)
  for (const args of calls) assert.equal(args[args.indexOf('--environment') + 1], 'local')
})

test('去除 Agent 文本中的终端控制字符', () => {
  const repo = new Repo()
  repo.requirement()
  repo.data(withRun({ tasks: [], gates: [{ id: 'gate_1', question: '\u001b[2J\u001b]0;x\u0007伪造\n第二行\u202e' }] }))
  const { stdout } = repo.raw()
  assert.doesNotMatch(stdout, /[\u001b\u0007\u202e]/)
  assert.match(stdout, /伪造 第二行/)
})

test('Linux 上拒绝调用屏幕阅读器 orca', { skip: process.platform !== 'linux' }, () => {
  const repo = new Repo()
  const result = spawnSync(process.execPath, [SCRIPT, '--orca', 'orca'], { cwd: repo.path, env, encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /屏幕阅读器/)
})
