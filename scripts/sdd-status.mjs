#!/usr/bin/env node
// 汇总所有进行中需求的状态（规范 v2.1 第 05、06 章）。只读：只调用 Orca 查询命令，不调用会消费消息的 check。
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const USAGE = `用法: node sdd-status.mjs [选项]

  --all            同时显示已合入主干的需求
  --main <ref>     主干引用，默认 origin/main，不存在时用 main
  --orca <命令>    Orca 命令名或路径；默认 Linux 为 orca-ide，其他系统为 orca（也可用环境变量 SDD_ORCA）
  --json           输出 JSON

退出码: 0 信息完整；2 参数错误，或 Orca 信息不完整（未知项显示为 ?）`

const DEFAULT_MINUTES = 90
const MAX_REQUIREMENTS = 3
const MAX_WORKERS_PER_REQUIREMENT = 2
const ORCA_TIMEOUT_MS = 30_000
const CHECKER = fileURLToPath(new URL('./sdd-check-baseline.mjs', import.meta.url))

class UsageError extends Error {}
class OrcaError extends Error {}

let root = process.cwd()

function git(...args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
  } catch (error) {
    throw new UsageError(`git ${args[0]} 执行失败：${String(error.stderr || error.message).trim()}`)
  }
}
const gitOk = (...args) => spawnSync('git', args, { cwd: root, stdio: 'ignore' }).status === 0
const lines = (text) => text.split(/\r?\n/).filter(Boolean)

// Agent 写的文本会显示在人的终端里，须去掉控制字符，避免转义序列改写屏幕内容。
function clean(text, limit = 100) {
  const flat = String(text ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim()
  const characters = [...flat]
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : flat
}

// ---------- Orca ----------

function orcaClient(command) {
  if (process.platform === 'linux' && basename(command) === 'orca') {
    throw new UsageError('Linux 上的 orca 是 GNOME 屏幕阅读器，请使用 orca-ide')
  }
  return (...args) => {
    const argv = ['orchestration', ...args, '--environment', 'local', '--json']
    const options = { cwd: root, encoding: 'utf8', timeout: ORCA_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }
    let result
    if (process.platform === 'win32') {
      // Windows 的 .cmd 入口须经 shell 启动，因此只允许不含特殊字符的参数。
      const unsafe = argv.find((arg) => !/^[\w.:/+=-]+$/.test(arg))
      if (unsafe) throw new OrcaError(`参数含有不安全字符：${clean(unsafe)}`)
      result = spawnSync(`"${command}" ${argv.join(' ')}`, { ...options, shell: true })
    } else {
      result = spawnSync(command, argv, options)
    }
    if (result.error?.code === 'ENOENT') throw new OrcaError(`找不到命令 ${command}`)
    if (result.error?.code === 'ETIMEDOUT') throw new OrcaError(`${args[0]} 超时`)
    if (result.error) throw new OrcaError(`${args[0]} 执行失败：${result.error.message}`)
    let output
    try {
      output = JSON.parse(result.stdout)
    } catch {
      throw new OrcaError(`${args[0]} 没有返回 JSON：${clean(result.stderr || result.stdout) || `退出码 ${result.status}`}`)
    }
    if (output.ok !== true || !output.result) {
      throw new OrcaError(`${args[0]} 失败：${clean(output.error?.message ?? output.error?.code ?? '未知错误')}`)
    }
    return output.result
  }
}

function rows(result, key, command) {
  if (!Array.isArray(result[key])) throw new OrcaError(`${command} 的返回结构不符合预期，请核对 Orca 版本`)
  return result[key]
}

function paged(orca, key, ...args) {
  const all = []
  const seen = new Set()
  let cursor
  do {
    const page = orca(...args, '--limit', '100', ...(cursor ? ['--cursor', cursor] : []))
    all.push(...rows(page, key, args[0]))
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) throw new OrcaError(`${args[0]} 分页游标重复`)
    seen.add(cursor)
  } while (cursor)
  return all
}

// Orca 的本地时间戳是不带时区的 UTC。
function parseTime(text) {
  if (!text) return undefined
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text) ? `${text.replace(' ', 'T')}Z` : text
  const time = Date.parse(iso)
  return Number.isNaN(time) ? undefined : time
}

function budgetMinutes(spec) {
  const match = String(spec ?? '').match(/预期时长[*\s]*[：:]\s*<?\s*(\d+)\s*>?\s*分钟/)
  return match ? Number(match[1]) : DEFAULT_MINUTES
}

function readRun(orca, runId) {
  const tasks = rows(orca('task-list', '--run', runId, '--full'), 'tasks', 'task-list')
  const gates = rows(orca('gate-list', '--run', runId, '--status', 'pending'), 'gates', 'gate-list')
  const questions = rows(orca('inbox', '--run', runId, '--pending-questions', '--limit', '100'), 'messages', 'inbox')
  const workers = paged(orca, 'workers', 'worker-list', '--run', runId)
  const title = new Map(tasks.map((task) => [task.id, clean(task.display_name || task.task_title || task.spec, 40)]))
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const decisions = [
    ...gates.map((gate) => `门禁 ${gate.id}：${clean(gate.question)}`),
    ...questions.map((item) => `提问 ${item.id}：${clean(item.body || item.subject)}`)
  ]

  // 提问也会体现在 Worker 状态里，只补充没有对应提问的等待项，避免重复计数。
  const waiting = new Set(questions.map((item) => item.from))
  const lost = []
  for (const worker of workers) {
    const attention = worker.attention ?? []
    const label = `${title.get(worker.taskId) ?? worker.taskId}（${worker.dispatchId}）`
    const task = byId.get(worker.taskId)
    if (worker.liveness === 'exited' && task?.status === 'dispatched' && task.dispatch_id === worker.dispatchId) {
      lost.push(`${label} 进程已退出但任务未结束`)
    } else if (attention.includes('unverifiable') && worker.state !== 'starting' && task?.status !== 'completed') {
      // 启动的几秒内进程尚未登记，也会显示 unverifiable；启动结果不明时 state 会变为 start_unknown。
      lost.push(`${label} 状态无法确认`)
    }
    const kind = attention.includes('approval') ? '权限批准' : attention.some((item) => ['input', 'guidance'].includes(item)) ? '输入' : undefined
    if (kind && !waiting.has(worker.dispatchId)) decisions.push(`Worker 等待${kind}：${label}`)
    if (kind) waiting.add(worker.dispatchId)
  }

  const running = tasks.filter((task) => task.status === 'dispatched')
  const overdue = []
  const notes = tasks.filter((task) => task.status === 'failed').map((task) => `任务失败：${title.get(task.id)}`)
  for (const task of running) {
    if (waiting.has(task.dispatch_id)) continue // 等人的时间不算超时
    const started = parseTime(orca('dispatch-show', '--task', task.id).dispatch?.dispatched_at)
    if (started === undefined) {
      notes.push(`无法读取开始时间：${title.get(task.id)}`)
      continue
    }
    const minutes = Math.floor((Date.now() - started) / 60_000)
    const budget = budgetMinutes(task.spec)
    if (minutes > budget) overdue.push(`${title.get(task.id)}：已运行 ${minutes} 分钟，预期 ${budget} 分钟`)
  }
  return {
    decisions,
    ready: tasks.filter((task) => task.status === 'ready').map((task) => title.get(task.id)),
    overdue,
    lost,
    running: running.length,
    tasks: tasks.length,
    notes
  }
}

// ---------- Git 与规格 ----------

function worktrees() {
  const byBranch = new Map()
  for (const block of git('worktree', 'list', '--porcelain').split(/\r?\n\r?\n/)) {
    const path = block.match(/^worktree (.+)$/m)?.[1]
    const branch = block.match(/^branch refs\/heads\/(.+)$/m)?.[1]
    if (path && branch) byBranch.set(branch, path)
  }
  return byBranch
}

function archivedIn(ref, reqId) {
  const base = 'openspec/changes/archive/'
  return git('ls-tree', '-z', '--name-only', ref, '--', base)
    .split('\0')
    .some((path) => new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${reqId}$`).test(path.slice(base.length)))
}

function age(seconds) {
  const minutes = Math.max(0, Math.floor(Date.now() / 60_000 - seconds / 60))
  if (minutes < 60) return `${minutes} 分钟前`
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)} 小时前` : `${Math.floor(minutes / 1440)} 天前`
}

function requirements(main, includeMerged) {
  const checkouts = worktrees()
  const names = lines(git('for-each-ref', '--format=%(refname:strip=3)', 'refs/heads/feat/'))
  const found = []
  for (const reqId of names) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(reqId)) continue
    const branch = `feat/${reqId}`
    const dir = `openspec/changes/${reqId}`
    // 主 Agent 可能尚未提交 tasks.md，优先读取其 Worktree 中的文件。
    const read = (name) => {
      const local = checkouts.has(branch) ? join(checkouts.get(branch), dir, name) : undefined
      if (local && existsSync(local)) return readFileSync(local, 'utf8')
      return gitOk('cat-file', '-e', `${branch}:${dir}/${name}`) ? git('show', `${branch}:${dir}/${name}`) : undefined
    }
    const merged = main !== undefined && archivedIn(main, reqId)
    const archived = archivedIn(branch, reqId)
    const proposal = read('proposal.md')
    const child = names.some((other) => other !== reqId && reqId.startsWith(`${other}-`))
    if (!archived && proposal === undefined && (child || !/^req-\d+/.test(reqId))) continue // -be / -fe / -verify 等分支
    if (merged && !includeMerged) continue

    const [sha, time, subject] = git('log', '-1', '--format=%h%x00%ct%x00%s', branch).trim().split('\0')
    found.push({
      reqId,
      branch,
      merged,
      archived,
      frozen: /^\s*-\s+\*\*状态\*\*\s*[：:]\s*`?frozen`?\s*$/m.test(proposal ?? ''),
      version: clean(proposal?.match(/^\s*-\s+\*\*版本\*\*\s*[：:]\s*`?([^`\s]+)/m)?.[1], 12),
      runId: read('tasks.md')?.match(/Run ID[^\n]*?\b(run_[0-9a-z]+)\b/i)?.[1],
      delivered: gitOk('cat-file', '-e', `${branch}:${dir}/delivery.md`),
      commit: { sha, age: age(Number(time)), subject: clean(subject, 60) }
    })
  }
  return found
}

function acceptance(item, main) {
  if (!item.delivered || item.archived) return undefined
  const args = [CHECKER, item.reqId, '--phase', 'uat', '--head', item.branch, '--json', ...(main ? ['--main', main] : [])]
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  try {
    const output = JSON.parse(result.stdout)
    if (output.ok === true && result.status === 0) return { ok: true }
    const failed = (output.checks ?? []).filter((check) => !check.ok).map((check) => check.title)
    return { ok: false, reason: failed.join('、') || clean(output.error) }
  } catch {
    return { ok: false, reason: '基线检查脚本运行失败' }
  }
}

// ---------- 汇总 ----------

function stateOf(item, run, ready) {
  if (item.merged) return '已合入'
  if (item.archived) return '已归档，待合入'
  if (run?.decisions.length) return '待决策'
  if (!item.frozen) return '澄清中'
  if (ready?.ok) return '待人工验收'
  if (run?.tasks) return '异步推进中'
  return run === undefined && item.runIds.length ? '未知' : '已冻结，未派发'
}

function collect(values) {
  root = git('rev-parse', '--show-toplevel').replace(/\r?\n$/, '')
  const isCommit = (ref) => gitOk('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`)
  if (values.main && !isCommit(values.main)) throw new UsageError(`主干引用不存在：${values.main}`)
  const main = values.main ?? ['origin/main', 'main'].find(isCommit)
  const orca = orcaClient(values.orca || process.env.SDD_ORCA || (process.platform === 'linux' ? 'orca-ide' : 'orca'))

  const warnings = []
  if (!main) warnings.push('找不到主干引用，无法识别已合入的需求，也未检查主干前移；可用 --main 指定')
  const found = requirements(main, values.all)
  let runs
  try {
    runs = paged(orca, 'runs', 'run-list')
  } catch (error) {
    if (!(error instanceof OrcaError)) throw error
    warnings.push(`无法读取 Orca：${error.message}。相关列显示为 ?，不代表没有待处理事项`)
  }

  let complete = runs !== undefined
  const items = found.map((item) => {
    const named = (runs ?? []).filter((run) => String(run.objective ?? '').trim() === item.reqId).map((run) => run.id)
    item.runIds = item.runId ? [item.runId] : named
    const notes = []
    const active = !item.archived && !item.merged
    if (active && !item.runId && named.length) notes.push(`tasks.md 未记录 Run ID，已按名称匹配：${named.join('、')}`)
    const unrecorded = item.runId ? named.filter((id) => id !== item.runId) : []
    if (active && unrecorded.length) notes.push(`存在未记录的同名 Run，未计入：${unrecorded.join('、')}`)

    let run
    if (active && runs && item.runIds.length) {
      try {
        const parts = item.runIds.map((id) => readRun(orca, id))
        const merge = (key) => parts.flatMap((part) => part[key])
        const sum = (key) => parts.reduce((total, part) => total + part[key], 0)
        run = { decisions: merge('decisions'), ready: merge('ready'), overdue: merge('overdue'), lost: merge('lost'), running: sum('running'), tasks: sum('tasks') }
        notes.push(...merge('notes'))
      } catch (error) {
        if (!(error instanceof OrcaError)) throw error
        complete = false
        notes.push(`Orca 信息不完整：${error.message}`)
      }
    }
    if (run?.running > MAX_WORKERS_PER_REQUIREMENT) notes.push(`活跃 Worker ${run.running} 个，超过上限 ${MAX_WORKERS_PER_REQUIREMENT}`)
    if (run?.tasks && !item.frozen) notes.push('规格未冻结，但已创建任务')
    const accepted = item.merged ? undefined : acceptance(item, main)
    if (accepted && !accepted.ok) notes.push(`delivery.md 已提交，但未通过基线检查：${accepted.reason}`)
    // 没有 Run 与读不到 Run 必须区分：前者显示 -，后者显示 ?。
    const known = !active || (runs !== undefined && (run !== undefined || item.runIds.length === 0))
    return {
      reqId: item.reqId,
      version: item.version,
      state: active && !known && item.frozen && !accepted?.ok ? '未知' : stateOf(item, run, accepted),
      known,
      runIds: item.runIds,
      run,
      readyForAcceptance: accepted?.ok === true,
      commit: item.commit,
      notes
    }
  })
  const progressing = items.filter((item) => ['异步推进中', '待决策'].includes(item.state)).length
  const workers = items.reduce((total, item) => total + (item.run?.running ?? 0), 0)
  if (progressing > MAX_REQUIREMENTS) warnings.push(`同时推进 ${progressing} 个需求，超过上限 ${MAX_REQUIREMENTS}`)
  return { complete, summary: { progressing, workers }, items, warnings }
}

// ---------- 输出 ----------

const width = (text) =>
  [...text].reduce((total, char) => total + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/u.test(char) ? 2 : 1), 0)

function table(data) {
  const widths = data[0].map((_, column) => Math.max(...data.map((row) => width(row[column]))))
  return data.map((row) => row.map((cell, i) => cell + ' '.repeat(widths[i] - width(cell))).join('  ').trimEnd()).join('\n')
}

function print({ complete, summary, items, warnings }) {
  if (items.length === 0) {
    console.log('没有进行中的需求')
  } else {
    const count = (item, key) => (item.run ? String(item.run[key].length) : item.known ? '-' : '?')
    console.log(table([
      ['需求', '状态', '待决策', '就绪未派发', '运行超时', '失联', '待验收', '最新提交'],
      ...items.map((item) => [
        item.version ? `${item.reqId} ${item.version}` : item.reqId,
        item.state,
        count(item, 'decisions'),
        count(item, 'ready'),
        count(item, 'overdue'),
        count(item, 'lost'),
        item.readyForAcceptance ? '是' : '否',
        `${item.commit.sha} ${item.commit.age}`
      ])
    ]))
    const unknown = complete ? '' : '（信息不完整）'
    console.log(`\n推进中需求 ${summary.progressing}/${MAX_REQUIREMENTS}，活跃 Worker ${summary.workers}/${MAX_REQUIREMENTS * MAX_WORKERS_PER_REQUIREMENT}${unknown}`)
  }
  const details = items.flatMap((item) => [
    ...(item.run?.decisions ?? []).map((text) => `${item.reqId} [待决策] ${text}`),
    ...(item.run?.lost ?? []).map((text) => `${item.reqId} [失联] ${text}，先核查，勿直接重派`),
    ...(item.run?.overdue ?? []).map((text) => `${item.reqId} [超时] ${text}`),
    ...(item.run?.ready ?? []).map((text) => `${item.reqId} [未派发] ${text}`),
    ...(item.readyForAcceptance ? [`${item.reqId} [待验收] 查看 openspec/changes/${item.reqId}/delivery.md`] : []),
    ...item.notes.map((text) => `${item.reqId} [注意] ${text}`)
  ])
  if (details.length) console.log(`\n需要关注：\n${details.map((text) => `  ${text}`).join('\n')}`)
  for (const warning of warnings) console.log(`\n[警告] ${warning}`)
}

const wantsJson = process.argv.includes('--json')
try {
  let values
  try {
    values = parseArgs({
      options: {
        all: { type: 'boolean', default: false },
        main: { type: 'string' },
        orca: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false }
      }
    }).values
  } catch (error) {
    throw new UsageError(error.message)
  }
  if (values.help) {
    console.log(USAGE)
  } else {
    const result = collect(values)
    if (values.json) console.log(JSON.stringify(result, null, 2))
    else print(result)
    process.exitCode = result.complete ? 0 : 2
  }
} catch (error) {
  const message = error instanceof UsageError ? error.message : `内部错误：${error.stack}`
  if (wantsJson) console.log(JSON.stringify({ complete: false, error: message }, null, 2))
  else console.error(`无法汇总：${message}\n\n${USAGE}`)
  process.exitCode = 2
}
