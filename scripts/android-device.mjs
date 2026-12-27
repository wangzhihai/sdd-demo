#!/usr/bin/env node
// 为当前 Worktree 分配独占的 Android 测试设备（模拟器或已登记的真机），并保证命令只作用于它（规范 v2.1 第 08 章）。无第三方依赖。
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const USAGE = `用法（须先运行 init-worktree-env.mjs）:

  node android-device.mjs start [--device <设备>] [--window]     分配设备并等待就绪；已分配时直接返回
  node android-device.mjs exec [--app <applicationId>] -- <命令>  对本 Worktree 的设备执行命令
  node android-device.mjs stop                                   关闭模拟器，或清理并归还真机

  --device   emulator、physical 或某台已登记真机的序列号
             未指定时依次取环境变量、.env.test 中的 ANDROID_DEVICE；仍没有时，本机登记过真机则用真机，否则用模拟器
  --window   显示模拟器窗口，默认不显示
  --app      执行前确认设备中的该应用由当前提交构建（versionName 以 +<提交号> 结尾）

exec 会传入 .env.test 中的变量和 ANDROID_SERIAL（adb、Gradle 据此选择设备），并把参数中的 {ANDROID_SERIAL} 换成设备号，
如: exec --app com.example.app -- maestro --device {ANDROID_SERIAL} test tests/acceptance/android
两种设备都会把本 Worktree 的 10 个端口转发到本机，应用统一访问 http://127.0.0.1:<BACKEND_PORT>。

真机登记: ~/.sdd/android/devices.txt，每行一个序列号，# 之后为备注。只使用登记过的真机；
          分配和归还时会卸载 ANDROID_APP_ID 指定的应用及其 .test 包，并清除其数据。
读取: ANDROID_AVD（使用模拟器时必填）、ANDROID_APP_ID（使用真机时必填，多个用逗号分隔）、
      ANDROID_HOME 或 ANDROID_SDK_ROOT（未设置时从 PATH 查找）
退出码: 0 成功；1 设备或命令失败、没有空闲设备，或应用与当前提交不符；2 参数或环境错误`

const ENV_FILE = '.env.test'
const MARKER = 'debug.sdd.worktree'
// adb 只自动发现 5554–5585 范围内的模拟器，每台占用相邻的两个端口。
const FIRST_PORT = 5554
const SLOTS = 16
const PORTS_PER_WORKTREE = 10
// 占用登记放在用户目录下，使同一台机器上的不同仓库也不会分到同一台真机。
const MACHINE_DIR = join(process.env.SDD_HOME || join(homedir(), '.sdd'), 'android')
const LOCK_PORT = 19_998
const ANIMATIONS = ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale']
const APP_ID = /^[A-Za-z]\w*(\.[A-Za-z]\w*)+$/
const BOOT_TIMEOUT_MS = Number(process.env.SDD_ANDROID_BOOT_TIMEOUT_MS) || 300_000

class UsageError extends Error {}

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8' })
  if (result.status !== 0) throw new UsageError(`git ${args[0]} 执行失败：${result.error?.message ?? result.stderr.trim()}`)
  return result.stdout.replace(/\r?\n$/, '')
}

function parseEnv(text) {
  const values = {}
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/)
    if (match) values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2')
  }
  return values
}

function loadContext() {
  const root = realpathSync.native(git('rev-parse', '--show-toplevel'))
  const envPath = join(root, ENV_FILE)
  if (!existsSync(envPath) || !existsSync(join(root, '.sdd-tmp'))) throw new UsageError(`找不到 ${ENV_FILE} 或 .sdd-tmp/，请先运行 init-worktree-env.mjs`)
  const hash = createHash('sha256').update(root).digest('hex')
  return {
    root,
    id: hash.slice(0, 16),
    slot: Number.parseInt(hash.slice(16, 24), 16) % SLOTS,
    env: { ...process.env, ...parseEnv(readFileSync(envPath, 'utf8')) },
    statePath: join(root, '.sdd-tmp', 'android.json'),
    logPath: join(root, '.sdd-tmp', 'emulator.log')
  }
}

function sdkTool(env, directory, name) {
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT
  const file = process.platform === 'win32' ? `${name}.exe` : name
  return sdk ? join(sdk, directory, file) : file
}

function adb({ env }, ...args) {
  const tool = sdkTool(env, 'platform-tools', 'adb')
  const result = spawnSync(tool, args, { env, encoding: 'utf8', timeout: 30_000 })
  if (result.error?.code === 'ENOENT') throw new UsageError(`找不到 ${tool}，请安装 Android SDK Platform-Tools 并设置 ANDROID_HOME`)
  return { ok: result.status === 0, output: (result.stdout ?? '').trim(), reason: (result.stderr || result.stdout || '').trim() }
}

// 返回 设备号 -> 状态；可用时状态为 device，其他如 offline、unauthorized。
const connected = (context) =>
  new Map(adb(context, 'devices').output.split(/\r?\n/).slice(1).map((line) => line.trim().split(/\s+/)).filter((fields) => fields.length > 1))
const listed = (context, serial) => connected(context).has(serial)
const property = (context, serial, name) => {
  const { ok, output } = adb(context, '-s', serial, 'shell', 'getprop', name)
  return ok ? output : undefined
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

const readState = ({ statePath }) => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : undefined)

// 只有模拟器记录了进程号。
const isPhysical = (state) => state.pid === undefined

// 模拟器的设备号会被其他 Worktree 重复使用，因此每次操作前都核对设备内的归属标记。
// 标记在开机后写入，设备重启会丢失；此时以本脚本启动的进程是否仍在运行为准。
function ownership(context, state) {
  if (isPhysical(state)) {
    const lease = readLease(state.serial)
    if (lease?.id !== context.id) return 'gone'
    if (connected(context).get(state.serial) !== 'device') return 'offline'
    return lease.ready ? 'ready' : 'starting'
  }
  const marker = listed(context, state.serial) ? property(context, state.serial, MARKER) : undefined
  if (marker) return marker === context.id ? 'ready' : 'other'
  return alive(state.pid) ? 'starting' : 'gone'
}

const listenable = (port) =>
  new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => resolve(true)))
  })
const portFree = async (context, port) =>
  !listed(context, `emulator-${port}`) && (await listenable(port)) && (await listenable(port + 1))

const logTail = ({ logPath }) =>
  existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split(/\r?\n/).slice(-5).join('\n') : ''

function terminate(pid) {
  try {
    process.kill(pid)
  } catch {}
}

// 返回 true 表示已就绪；false 表示端口被别人抢先占用，应换端口重试。
async function waitForBoot(context, { serial, pid }) {
  const deadline = Date.now() + BOOT_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (!alive(pid)) return false
    if (listed(context, serial) && property(context, serial, 'sys.boot_completed') === '1' && alive(pid)) {
      const marker = property(context, serial, MARKER)
      if (marker && marker !== context.id) return false
      adb(context, '-s', serial, 'shell', 'setprop', MARKER, context.id)
      if (property(context, serial, MARKER) !== context.id) throw new Error('无法写入模拟器归属标记')
      // 关闭动画，减少界面测试的偶发失败
      for (const name of ANIMATIONS) adb(context, '-s', serial, 'shell', 'settings', 'put', 'global', name, '0')
      return true
    }
    await sleep(Math.min(2_000, BOOT_TIMEOUT_MS / 10))
  }
  throw new Error(`等待模拟器开机超时\n${logTail(context)}`)
}

function launch(context, port, window) {
  const tool = sdkTool(context.env, 'emulator', 'emulator')
  // -read-only 允许多个 Worktree 同时使用同一个 AVD，且每次启动都是干净状态。
  const args = ['-avd', context.env.ANDROID_AVD, '-port', String(port), '-read-only', '-no-snapshot', '-no-audio', '-no-boot-anim']
  const log = openSync(context.logPath, 'w')
  const child = spawn(tool, window ? args : [...args, '-no-window'], { env: context.env, detached: true, stdio: ['ignore', log, log] })
  closeSync(log)
  return new Promise((resolve, reject) => {
    child.once('error', (error) => reject(new UsageError(`无法启动 ${tool}：${error.message}`)))
    child.once('spawn', () => {
      child.unref()
      resolve(child.pid)
    })
  })
}

async function startEmulator(context, window) {
  if (!/^[\w.-]+$/.test(context.env.ANDROID_AVD ?? '')) throw new UsageError('未设置 ANDROID_AVD，请写入 .env.test.template 后重新初始化')
  for (let step = 0; step < SLOTS; step++) {
    const port = FIRST_PORT + ((context.slot + step) % SLOTS) * 2
    if (!(await portFree(context, port))) continue
    const next = { serial: `emulator-${port}`, pid: await launch(context, port, window) }
    writeFileSync(context.statePath, JSON.stringify(next))
    try {
      if (await waitForBoot(context, next)) return next.serial
    } catch (error) {
      terminate(next.pid)
      rmSync(context.statePath, { force: true })
      throw error
    }
    const taken = !(await portFree(context, port))
    terminate(next.pid)
    rmSync(context.statePath, { force: true })
    if (!taken) throw new Error(`模拟器启动后退出：\n${logTail(context)}`)
  }
  throw new Error('没有可用的模拟器端口（5554–5585）')
}

// 转发在设备重连或 adb 重启后会丢失，因此每次执行命令前都重新建立。
function forwardPorts(context, serial) {
  for (const port of worktreePorts(context)) {
    const { ok, reason } = adb(context, '-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`)
    if (!ok) throw new Error(`无法把设备端口 ${port} 转发到本机：${reason}`)
  }
}

function worktreePorts({ env }) {
  const base = Number(env.SDD_PORT_BASE)
  if (!Number.isInteger(base) || base <= 0) throw new UsageError(`${ENV_FILE} 中没有 SDD_PORT_BASE，请重新运行 init-worktree-env.mjs`)
  return Array.from({ length: PORTS_PER_WORKTREE }, (_, i) => base + i)
}

function registeredDevices() {
  const path = join(MACHINE_DIR, 'devices.txt')
  if (!existsSync(path)) return []
  const serials = readFileSync(path, 'utf8').split(/\r?\n/).map((line) => line.replace(/#.*/, '').trim()).filter(Boolean)
  const invalid = serials.find((serial) => !/^\w[\w.:-]*$/.test(serial) || serial.startsWith('emulator-'))
  if (invalid) throw new UsageError(`${path} 中的序列号不正确：${invalid}（每行一个真机序列号，不登记模拟器）`)
  return [...new Set(serials)]
}

const leasePath = (serial) => join(MACHINE_DIR, 'leases', `${encodeURIComponent(serial)}.json`)
const readLease = (serial) => (existsSync(leasePath(serial)) ? JSON.parse(readFileSync(leasePath(serial), 'utf8')) : undefined)
const writeLease = (serial, lease) => writeFileSync(leasePath(serial), JSON.stringify(lease))

// 占用者的 Worktree 已删除、已清理或已换设备时，登记自动失效。
function leaseActive(serial, lease) {
  try {
    return JSON.parse(readFileSync(join(lease.root, '.sdd-tmp', 'android.json'), 'utf8')).serial === serial
  } catch {
    return false
  }
}

// 以监听固定端口作为本机互斥锁：进程异常退出时由系统释放，不会留下死锁。
async function withLock(action) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const server = createServer()
    const locked = await new Promise((resolve) => {
      server.once('error', () => resolve(false))
      server.listen({ port: LOCK_PORT, host: '127.0.0.1', exclusive: true }, () => resolve(true))
    })
    if (locked) {
      try {
        return action()
      } finally {
        await new Promise((resolve) => server.close(resolve))
      }
    }
    await sleep(50)
  }
  throw new UsageError(`无法取得设备分配锁：端口 ${LOCK_PORT} 被占用`)
}

function uninstall(context, serial, app) {
  const installed = () => adb(context, '-s', serial, 'shell', 'pm', 'path', app).output.startsWith('package:')
  if (!installed()) return
  const { reason } = adb(context, '-s', serial, 'uninstall', app)
  if (installed()) throw new Error(`无法从真机 ${serial} 卸载 ${app}：${reason}`)
}

function wake(context, serial) {
  adb(context, '-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP')
  adb(context, '-s', serial, 'shell', 'wm', 'dismiss-keyguard')
}

// 真机不会自动恢复初始状态：清掉旧安装包与数据，并记下原设置以便归还时恢复。
function prepare(context, serial) {
  const lease = readLease(serial)
  for (const app of lease.apps) uninstall(context, serial, app)
  if (!lease.settings) {
    lease.settings = {}
    for (const name of [...ANIMATIONS, 'stay_on_while_plugged_in']) {
      const { ok, output } = adb(context, '-s', serial, 'shell', 'settings', 'get', 'global', name)
      if (ok) lease.settings[name] = output
    }
    writeLease(serial, lease)
  }
  for (const name of Object.keys(lease.settings)) {
    adb(context, '-s', serial, 'shell', 'settings', 'put', 'global', name, ANIMATIONS.includes(name) ? '0' : '7') // 7：充电时保持亮屏
  }
  wake(context, serial)
  writeLease(serial, { ...lease, ready: true })
}

function restore(context, serial) {
  const lease = readLease(serial)
  for (const app of lease.apps) uninstall(context, serial, app)
  for (const [name, value] of Object.entries(lease.settings ?? {})) {
    if (/^[\d.]+$/.test(value)) adb(context, '-s', serial, 'shell', 'settings', 'put', 'global', name, value)
    else adb(context, '-s', serial, 'shell', 'settings', 'delete', 'global', name)
  }
  for (const port of worktreePorts(context)) adb(context, '-s', serial, 'reverse', '--remove', `tcp:${port}`)
  rmSync(leasePath(serial), { force: true })
}

async function startPhysical(context, wanted) {
  const ids = (context.env.ANDROID_APP_ID ?? '').split(',').map((id) => id.trim()).filter(Boolean)
  if (!ids.length || !ids.every((id) => APP_ID.test(id))) throw new UsageError('使用真机须设置 ANDROID_APP_ID（应用的 applicationId），请写入 .env.test.template 后重新初始化')
  const registered = registeredDevices()
  if (!registered.length) throw new UsageError(`没有登记真机，请把序列号写入 ${join(MACHINE_DIR, 'devices.txt')}`)
  if (wanted !== 'physical' && !registered.includes(wanted)) throw new UsageError(`真机 ${wanted} 未登记，不能使用`)
  const online = connected(context)
  const apps = ids.flatMap((id) => [id, `${id}.test`])
  mkdirSync(join(MACHINE_DIR, 'leases'), { recursive: true })
  const unavailable = []
  const serial = await withLock(() => {
    for (const candidate of wanted === 'physical' ? registered : [wanted]) {
      const lease = readLease(candidate)
      if (online.get(candidate) !== 'device') unavailable.push(`${candidate}：${online.get(candidate) ?? '未连接'}`)
      else if (lease && lease.id !== context.id && leaseActive(candidate, lease)) unavailable.push(`${candidate}：正被 ${lease.root} 使用`)
      else {
        writeFileSync(context.statePath, JSON.stringify({ serial: candidate }))
        // 沿用失效登记中的应用与原设置，由本次分配补做上一个占用者没做完的清理。
        writeLease(candidate, { id: context.id, root: context.root, apps: [...new Set([...(lease?.apps ?? []), ...apps])], settings: lease?.settings })
        return candidate
      }
    }
  })
  if (!serial) throw new Error(`没有可用的真机：\n  ${unavailable.join('\n  ')}`)
  prepare(context, serial)
  return serial
}

async function start(context, device, window) {
  const wanted = device || process.env.ANDROID_DEVICE || context.env.ANDROID_DEVICE || (registeredDevices().length ? 'physical' : 'emulator')
  adb(context, 'start-server')
  const state = readState(context)
  let serial
  if (state) {
    const status = ownership(context, state)
    if (['ready', 'starting', 'offline'].includes(status)) {
      const kind = isPhysical(state) ? 'physical' : 'emulator'
      if (device && ![kind, state.serial].includes(device)) throw new Error(`本 Worktree 正在使用 ${state.serial}，更换设备前请先执行 stop`)
      if (status === 'offline') throw new Error(`真机 ${state.serial} 已断开或未授权，请重新连接；要换一台请先执行 stop`)
      // 上次启动可能因命令超时被中断，此时继续完成，不重复分配。
      if (status === 'ready') serial = state.serial
      else if (isPhysical(state)) {
        prepare(context, state.serial)
        serial = state.serial
      } else if (await waitForBoot(context, state)) serial = state.serial
    }
    if (!serial) rmSync(context.statePath, { force: true })
  }
  if (!serial && window && wanted !== 'emulator') throw new UsageError('--window 只用于模拟器')
  serial ??= wanted === 'emulator' ? await startEmulator(context, window) : await startPhysical(context, wanted)
  forwardPorts(context, serial)
  const [brand, model, release, sdk] = ['ro.product.manufacturer', 'ro.product.model', 'ro.build.version.release', 'ro.build.version.sdk'].map((name) => property(context, serial, name) || '?')
  return `${serial}（${isPhysical(readState(context)) ? '真机' : '模拟器'}，${brand} ${model}，Android ${release} / API ${sdk}）`
}

function checkApp(context, serial, app) {
  if (!APP_ID.test(app)) throw new UsageError(`applicationId 格式不正确：${app}`)
  const version = adb(context, '-s', serial, 'shell', 'dumpsys', 'package', app).output.match(/^\s*versionName=(.*?)\s*$/m)?.[1]
  if (version === undefined) throw new Error(`设备中没有安装 ${app}`)
  const built = version.match(/\+([0-9a-f]{7,40})$/)?.[1]
  if (!built) throw new Error(`${app} 的 versionName（${version}）不以 +<提交号> 结尾，或构建时有未提交的改动`)
  const head = git('rev-parse', 'HEAD')
  if (!head.startsWith(built)) throw new Error(`已安装的 ${app} 由 ${built} 构建，当前提交是 ${head.slice(0, 10)}，请重新构建并安装`)
  if (git('status', '--porcelain')) throw new Error('工作区有未提交的改动，无法确认应用与当前提交一致')
}

function requireDevice(context) {
  const state = readState(context)
  const status = state && ownership(context, state)
  if (status === 'offline') throw new Error(`真机 ${state.serial} 已断开或未授权，请重新连接后重试`)
  if (status !== 'ready') throw new Error('本 Worktree 的测试设备未就绪，请先执行 start')
  if (isPhysical(state)) wake(context, state.serial)
  forwardPorts(context, state.serial)
  return state.serial
}

function exec(context, app, command) {
  const serial = requireDevice(context)
  if (app !== undefined) checkApp(context, serial, app)
  const [file, ...args] = command.map((arg) => arg.replaceAll('{ANDROID_SERIAL}', serial))
  const result = spawnSync(file, args, { env: { ...context.env, ANDROID_SERIAL: serial }, stdio: 'inherit' })
  if (result.error) throw new Error(`无法执行 ${file}：${result.error.message}`)
  if (result.status !== 0) throw new Error(`命令失败，退出码 ${result.status ?? result.signal}`)
}

async function stop(context) {
  const state = readState(context)
  const status = state ? ownership(context, state) : 'gone'
  if (state && isPhysical(state)) {
    if (['ready', 'starting'].includes(status)) restore(context, state.serial)
    // 只删除本 Worktree 的记录会使占用登记失效；其中的清理信息留给下一个使用者。
    else if (status === 'offline') console.log(`[注意] 真机 ${state.serial} 已断开，未能清理；下次分配时会自动补做`)
    rmSync(context.statePath, { force: true })
    return
  }
  if (status === 'ready') adb(context, '-s', state.serial, 'emu', 'kill')
  else if (status === 'starting') terminate(state.pid)
  // 设备号已属于其他 Worktree 时，只清除记录，不关闭对方的模拟器。
  for (let i = 0; ['ready', 'starting'].includes(status) && ownership(context, state) !== 'gone'; i++) {
    if (i >= 60) throw new Error(`模拟器 ${state.serial} 未能关闭，请检查后重试`)
    await sleep(500)
  }
  rmSync(context.statePath, { force: true })
}

try {
  const argv = process.argv.slice(2)
  const separator = argv.indexOf('--')
  const command = separator < 0 ? [] : argv.slice(separator + 1)
  let parsed
  try {
    parsed = parseArgs({
      args: separator < 0 ? argv : argv.slice(0, separator),
      allowPositionals: true,
      options: { device: { type: 'string' }, window: { type: 'boolean', default: false }, app: { type: 'string' }, help: { type: 'boolean', short: 'h', default: false } }
    })
  } catch (error) {
    throw new UsageError(error.message)
  }
  const { values, positionals } = parsed
  const action = positionals[0]
  if (values.help) {
    console.log(USAGE)
  } else {
    if (positionals.length !== 1 || !['start', 'exec', 'stop'].includes(action)) throw new UsageError('须指定 start、exec 或 stop')
    if ((action === 'exec') !== command.length > 0) throw new UsageError('exec 须在 -- 之后附带命令，其他操作不接受命令')
    if (values.app !== undefined && action !== 'exec') throw new UsageError('--app 只用于 exec')
    if (values.window && action !== 'start') throw new UsageError('--window 只用于 start')
    if (values.device !== undefined && (action !== 'start' || !values.device)) throw new UsageError('--device 只用于 start，且不能为空')
    const context = loadContext()
    if (action === 'start') console.log(`设备已就绪：${await start(context, values.device, values.window)}`)
    else if (action === 'exec') exec(context, values.app, command)
    else {
      await stop(context)
      console.log('本 Worktree 的测试设备已释放')
    }
  }
} catch (error) {
  const usage = error instanceof UsageError
  console.error(usage ? `${error.message}\n\n${USAGE}` : error.message)
  process.exitCode = usage ? 2 : 1
}
