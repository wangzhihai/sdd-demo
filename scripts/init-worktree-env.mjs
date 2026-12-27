#!/usr/bin/env node
// 为当前 Worktree 生成互不冲突的测试环境变量（规范 v2.1 第 04 章第 3 节）。不含数据库驱动，建库与删库命令由项目传入。
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isatty } from 'node:tty'
import { parseArgs } from 'node:util'

const USAGE = `用法: node init-worktree-env.mjs [--clean] [-- <命令> [参数...]]

  （无参数）       生成 .env.test；重复执行时端口、库名保持不变
  --clean          清理本 Worktree 的 .env.test 与 .sdd-tmp/
  -- <命令>        带上 .env.test 中的变量执行命令：生成后用于建库，清理前用于删库；停止本脚本时一并停止命令

生成的变量: SDD_ENV_ID SDD_PORT_BASE BACKEND_PORT FRONTEND_PORT TEST_DB_NAME REDIS_KEY_PREFIX BROWSER_PROFILE_DIR
项目自有变量写在已提交的 .env.test.template 中，可引用 {{TEST_DB_NAME}} 等上述变量，以及 {{PORT_0}} 至 {{PORT_9}}
（PORT_0 即 BACKEND_PORT，PORT_1 即 FRONTEND_PORT）。

退出码: 0 成功；1 传入的命令失败；2 参数或环境错误`

const ENV_FILE = '.env.test'
const TEMPLATE = '.env.test.template'
const TEMP_DIR = '.sdd-tmp'
const MARKER = '# 由 scripts/init-worktree-env.mjs 生成，请勿手改或提交；自定义变量请写入 .env.test.template'
// 避开各系统的临时端口范围（Linux 自 32768 起，macOS / Windows 自 49152 起）。
const PORT_START = 20_000
const PORTS_PER_WORKTREE = 10
const SLOTS = 1_000
// 收到停止信号后，留给命令自行收尾的时间。
const STOP_TIMEOUT = 10_000

class UsageError extends Error {}
class CommandError extends Error {}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.error) throw new UsageError(`无法执行 git：${result.error.message}`)
  if (result.status !== 0) throw new UsageError(`git ${args[0]} 执行失败：${result.stderr.trim()}`)
  return result.stdout
}

function identity(root) {
  const hash = createHash('sha256').update(root).digest('hex')
  const slug = basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+/, '').slice(0, 30).replace(/_+$/, '')
  return { id: `${slug || 'wt'}_${hash.slice(0, 8)}`, slot: Number.parseInt(hash.slice(8, 16), 16) % SLOTS }
}

function parseEnv(text) {
  const values = {}
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/)
    if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2')
  }
  return values
}

// 只认本脚本生成的文件，避免覆盖或清理人手写的配置。
function readManaged(root) {
  const path = join(root, ENV_FILE)
  if (!existsSync(path)) return undefined
  const text = readFileSync(path, 'utf8')
  return text.startsWith(MARKER) ? parseEnv(text) : null
}

function claimedPorts(root) {
  const claimed = new Set()
  for (const [, path] of git(root, 'worktree', 'list', '--porcelain').matchAll(/^worktree (.+)$/gm)) {
    if (!existsSync(path)) continue
    const other = realpathSync.native(path)
    if (other === root) continue
    const values = readManaged(other)
    if (values?.SDD_ENV_ID === identity(other).id) claimed.add(Number(values.SDD_PORT_BASE))
  }
  return claimed
}

function listenable(port, host) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', (error) => {
      if (['EADDRINUSE', 'EACCES'].includes(error.code)) resolve(false)
      else if (['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) resolve(true) // 本机没有该地址族
      else reject(new UsageError(`无法检测端口 ${port}：${error.message}`))
    })
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)))
  })
}

// 部分系统允许同一端口分别绑定具体地址与通配地址，须逐一检测。
async function isFree(port) {
  for (const host of ['127.0.0.1', '0.0.0.0', '::1', '::']) if (!(await listenable(port, host))) return false
  return true
}

async function busyPorts(base) {
  const busy = []
  for (let port = base; port < base + PORTS_PER_WORKTREE; port++) if (!(await isFree(port))) busy.push(port)
  return busy
}

async function choosePorts(slot, claimed) {
  for (let step = 0; step < SLOTS; step++) {
    const base = PORT_START + ((slot + step) % SLOTS) * PORTS_PER_WORKTREE
    if (!claimed.has(base) && (await busyPorts(base)).length === 0) return base
  }
  throw new UsageError(`${PORT_START}–${PORT_START + SLOTS * PORTS_PER_WORKTREE - 1} 中没有可用端口段`)
}

function quote(value) {
  if (/^[\w./:@-]*$/.test(value)) return value
  if (/['\r\n]/.test(value)) throw new UsageError(`Worktree 路径含有不支持的字符：${value}`)
  return `'${value}'`
}

function render(root, id, base) {
  const values = {
    SDD_ENV_ID: id,
    SDD_PORT_BASE: String(base),
    BACKEND_PORT: String(base),
    FRONTEND_PORT: String(base + 1),
    TEST_DB_NAME: `test_${id}`,
    REDIS_KEY_PREFIX: `test_${id}:`,
    BROWSER_PROFILE_DIR: join(root, TEMP_DIR, 'browser').replaceAll('\\', '/')
  }
  let text = `${MARKER}\n${Object.entries(values).map(([key, value]) => `${key}=${quote(value)}`).join('\n')}\n`
  const path = join(root, TEMPLATE)
  if (existsSync(path)) {
    const template = readFileSync(path, 'utf8')
    const duplicated = Object.keys(parseEnv(template)).filter((key) => key in values)
    if (duplicated.length) throw new UsageError(`${TEMPLATE} 不能重新定义：${duplicated.join('、')}`)
    const ports = Object.fromEntries(Array.from({ length: PORTS_PER_WORKTREE }, (_, i) => [`PORT_${i}`, String(base + i)]))
    const known = { ...values, ...ports }
    const filled = template.replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (_, name) => {
      if (!Object.hasOwn(known, name)) throw new UsageError(`${TEMPLATE} 引用了未知变量：{{${name}}}`)
      return known[name]
    })
    text += `\n# 以下来自 ${TEMPLATE}\n${filled.trimEnd()}\n`
  }
  return text
}

// 没有 ps 时（如精简容器）只能找到命令本身。
function processTree(pid) {
  const { stdout } = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
  const pairs = (stdout ?? '').trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number))
  const tree = [pid]
  for (const parent of tree) for (const [child, owner] of pairs) if (owner === parent) tree.push(child)
  return tree
}

function signalAll(pids, signal) {
  return pids.filter((pid) => {
    try {
      return process.kill(pid, signal)
    } catch {
      return false // 已退出
    }
  })
}

// npm start 之类的命令下面还有 sh 与真正的服务，只停止直接子进程会留下它们。
async function stopTree(pid, signal) {
  const tree = processTree(pid)
  signalAll(tree, signal)
  for (const deadline = Date.now() + STOP_TIMEOUT; Date.now() < deadline; await delay(50)) {
    if (signalAll(tree, 0).length === 0) return
  }
  signalAll(tree, 'SIGKILL')
}

async function runCommand(root, command) {
  if (command.length === 0) return
  const env = { ...process.env, ...parseEnv(readFileSync(join(root, ENV_FILE), 'utf8')) }
  const child = spawn(command[0], command.slice(1), { cwd: root, env, stdio: 'inherit' })
  let stopping
  const stop = (signal) => {
    // 在终端按 Ctrl+C 时，系统已通知全部进程，是否退出由命令决定。
    if (signal === 'SIGINT' && isatty(0)) return
    stopping ??= { signal, done: stopTree(child.pid, signal) }
  }
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP']
  for (const signal of signals) process.on(signal, stop)
  try {
    const { error, status, signal } = await new Promise((resolve) => {
      child.once('error', (error) => resolve({ error }))
      child.once('exit', (status, signal) => resolve({ status, signal }))
    })
    await stopping?.done
    if (error) throw new CommandError(`无法执行 ${command[0]}：${error.message}`)
    if (stopping) throw new CommandError(`${command[0]} 因收到 ${stopping.signal} 而停止`)
    if (status !== 0) throw new CommandError(`${command[0]} 失败，退出码 ${status ?? signal}`)
  } finally {
    for (const signal of signals) process.off(signal, stop)
  }
}

async function init(root, command) {
  const { id, slot } = identity(root)
  const existing = readManaged(root)
  if (existing === null) throw new UsageError(`${ENV_FILE} 不是本脚本生成的，未覆盖；请将其内容移入 ${TEMPLATE} 后删除`)
  if (spawnSync('git', ['check-ignore', '-q', '--', ENV_FILE], { cwd: root }).status !== 0) {
    throw new UsageError(`${ENV_FILE} 未被 Git 忽略或已被提交，请先加入 .gitignore，以免带入提交`)
  }
  const own = existing?.SDD_ENV_ID === id
  if (existing && !own) console.log(`[注意] 原 ${ENV_FILE} 属于其他 Worktree（${existing.SDD_ENV_ID}），已重新生成`)

  // 自己的服务可能正在运行，因此沿用原端口时不检测占用。
  const claimed = claimedPorts(root)
  const previous = own ? Number(existing.SDD_PORT_BASE) : Number.NaN
  const base = Number.isInteger(previous) && !claimed.has(previous) ? previous : await choosePorts(slot, claimed)
  const text = render(root, id, base)

  mkdirSync(join(root, TEMP_DIR, 'browser'), { recursive: true })
  writeFileSync(join(root, TEMP_DIR, '.gitignore'), '*\n') // 目录自我忽略，无需改动项目的 .gitignore
  const target = join(root, ENV_FILE)
  const temporary = join(root, TEMP_DIR, 'env')
  writeFileSync(temporary, text, { mode: 0o600 })
  renameSync(temporary, target) // 替换而非写入：若原文件是指向其他目录的链接，不会改到对方
  console.log(`已生成 ${ENV_FILE}\n  端口 ${base}–${base + PORTS_PER_WORKTREE - 1}\n  测试库 test_${id}\n  Redis 前缀 test_${id}:`)
  await runCommand(root, command)
}

async function clean(root, command) {
  const existing = readManaged(root)
  if (existing === null) throw new UsageError(`${ENV_FILE} 不是本脚本生成的，未清理`)
  if (existing === undefined) {
    if (command.length) throw new UsageError(`找不到 ${ENV_FILE}，未执行清理命令；请先重新初始化再清理，库名不会改变`)
  } else {
    // 变量若来自其他 Worktree，执行删库命令会删掉别人的数据。
    if (existing.SDD_ENV_ID !== identity(root).id) {
      throw new UsageError(`${ENV_FILE} 属于其他 Worktree（${existing.SDD_ENV_ID}），未清理；请先重新初始化`)
    }
    const busy = await busyPorts(Number(existing.SDD_PORT_BASE))
    if (busy.length) console.log(`[注意] 端口 ${busy.join('、')} 仍被占用，请确认测试服务已停止`)
    await runCommand(root, command)
  }
  rmSync(join(root, TEMP_DIR), { recursive: true, force: true })
  rmSync(join(root, ENV_FILE), { force: true })
  console.log('已清理本 Worktree 的测试环境')
}

try {
  const argv = process.argv.slice(2)
  const separator = argv.indexOf('--')
  const command = separator < 0 ? [] : argv.slice(separator + 1)
  if (separator >= 0 && command.length === 0) throw new UsageError('-- 之后缺少命令')
  let values
  try {
    values = parseArgs({
      args: separator < 0 ? argv : argv.slice(0, separator),
      options: { clean: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false } }
    }).values
  } catch (error) {
    throw new UsageError(error.message)
  }
  if (values.help) {
    console.log(USAGE)
  } else {
    const root = realpathSync.native(git(process.cwd(), 'rev-parse', '--show-toplevel').replace(/\r?\n$/, ''))
    await (values.clean ? clean : init)(root, command)
  }
} catch (error) {
  if (error instanceof CommandError) console.error(`命令失败：${error.message}`)
  else console.error(error instanceof UsageError ? `${error.message}\n\n${USAGE}` : `内部错误：${error.stack}`)
  process.exitCode = error instanceof CommandError ? 1 : 2
}
