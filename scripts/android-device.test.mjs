// 运行: node --test scripts/android-device.test.mjs
// 使用模拟的 adb、emulator 与真机；真实设备须在规范 08 章的验证项中实测。
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./android-device.mjs', import.meta.url))
const APP = 'com.example.app'
const options = { skip: process.platform === 'win32' }
const temporary = []
const alive = (pid) => {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

// 每台假设备是 devices/<端口或真机序列号>.json；模拟器有 pid，真机有 state、packages 与 settings。
const COMMON = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), net = require('node:net')
const dir = path.join(__dirname, '..', 'devices'), args = process.argv.slice(2)
const file = (port) => path.join(dir, port + '.json')
const load = (port) => { try { const d = JSON.parse(fs.readFileSync(file(port), 'utf8')); if (d.pid) process.kill(d.pid, 0); return d } catch { return undefined } }
const save = (port, value) => { fs.writeFileSync(file(port) + process.pid, JSON.stringify(value)); fs.renameSync(file(port) + process.pid, file(port)) }
`
const EMULATOR = `${COMMON}
if (args[1] === 'broken') { console.error('FATAL: unknown AVD'); process.exit(1) }
const port = Number(args[args.indexOf('-port') + 1])
const server = net.createServer().on('error', () => { console.error('port busy'); process.exit(1) })
server.listen(port, '127.0.0.1', () => {
  save(port, { pid: process.pid, props: {}, args })
  if (args[1] !== 'slow') setTimeout(() => { const d = load(port); d.props['sys.boot_completed'] = '1'; save(port, d) }, 100)
})
`
const ADB = `${COMMON}
if (args[0] === 'start-server') process.exit(0)
if (args[0] === 'devices') {
  console.log('List of devices attached')
  for (const name of fs.readdirSync(dir)) { const port = name.split('.')[0]; if (!name.endsWith('.json')) continue; const d = load(port); if (d) console.log((d.pid ? 'emulator-' : '') + port + '\\t' + (d.state ?? 'device')) }
  process.exit(0)
}
const port = args[1].replace('emulator-', ''), device = load(port)
if (!device || (device.state ?? 'device') !== 'device') { console.error('device not found'); process.exit(1) }
const [a, b, c, d, e, f] = args.slice(2)
if (a === 'emu' && b === 'kill') { process.kill(device.pid); process.exit(0) }
if (a === 'reverse') {
  if (device.noReverse) { console.error('reverse not supported'); process.exit(1) }
  const set = new Set(device.reverse)
  if (b === '--remove') set.delete(c); else set.add(b)
  device.reverse = [...set]; save(port, device)
}
if (a === 'uninstall') { if (device.locked) { console.error('DELETE_FAILED'); process.exit(1) } device.packages = device.packages.filter((name) => name !== b); save(port, device) }
if (b === 'pm') { if (!device.packages?.includes(d)) process.exit(1); console.log('package:/data/app/' + d) }
if (b === 'settings') {
  device.settings ??= {}
  if (c === 'get') console.log(device.settings[e] ?? 'null')
  if (c === 'put') device.settings[e] = f
  if (c === 'delete') delete device.settings[e]
  save(port, device)
}
if (b === 'getprop') console.log(device.props[c] ?? '')
if (b === 'setprop') { device.props[c] = d; save(port, device) }
if (b === 'dumpsys') console.log(device.version ? '  Packages:\\n    versionCode=1\\n    versionName=' + device.version : 'Unable to find package: ' + d)
`

function sandbox() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'sdd-android-')))
  temporary.push(base)
  for (const [name, text] of [['emulator', EMULATOR], ['platform-tools', ADB]]) {
    mkdirSync(join(base, 'sdk', name), { recursive: true })
    const path = join(base, 'sdk', name, name === 'emulator' ? 'emulator' : 'adb')
    writeFileSync(path, text)
    chmodSync(path, 0o755)
  }
  mkdirSync(join(base, 'sdk', 'devices'))
  const env = { ...process.env, ANDROID_HOME: join(base, 'sdk'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', SDD_ANDROID_BOOT_TIMEOUT_MS: '4000' }
  for (const name of ['ANDROID_SERIAL', 'ANDROID_DEVICE', 'ANDROID_APP_ID', 'ANDROID_AVD']) delete env[name]
  env.SDD_HOME = join(base, 'home')
  const devices = join(base, 'sdk', 'devices')
  return {
    env,
    phone(serial, extra) {
      writeFileSync(join(devices, `${serial}.json`), JSON.stringify({ props: { 'ro.product.model': serial }, packages: [], settings: { window_animation_scale: '1.0' }, ...extra }))
    },
    register(...lines) {
      mkdirSync(join(env.SDD_HOME, 'android'), { recursive: true })
      writeFileSync(join(env.SDD_HOME, 'android', 'devices.txt'), lines.join('\n'))
    },
    read: (name) => JSON.parse(readFileSync(join(devices, `${name}.json`), 'utf8')),
    devices: () => readdirSync(devices).filter((name) => name.endsWith('.json')).map((name) => ({ port: name.split('.')[0], ...JSON.parse(readFileSync(join(devices, name), 'utf8')) })).filter(({ pid }) => alive(pid)),
    change(port, edit) {
      const path = join(devices, `${port}.json`)
      const value = JSON.parse(readFileSync(path, 'utf8'))
      edit(value)
      writeFileSync(path, JSON.stringify(value))
    },
    repo(name, avd = 'sdd', extra = '', portBase = 20000) {
      const path = join(base, name)
      mkdirSync(join(path, '.sdd-tmp'), { recursive: true })
      writeFileSync(join(path, '.sdd-tmp', '.gitignore'), '*\n')
      writeFileSync(join(path, '.gitignore'), '.env.test\n')
      writeFileSync(join(path, '.env.test'), `ANDROID_AVD=${avd}\nSDD_PORT_BASE=${portBase}\nAPI_URL='http://127.0.0.1:20000'\n${extra}\n`)
      const git = (...args) => execFileSync('git', args, { cwd: path, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      git('init', '-q')
      git('config', 'user.name', 'test')
      git('config', 'user.email', 'test@example.com')
      git('add', '-A')
      git('commit', '-q', '-m', 'init')
      const start = (args) => spawn(process.execPath, [SCRIPT, ...args], { cwd: path, env })
      return {
        path,
        git,
        spawn: start,
        run: (...args) =>
          new Promise((resolve) => {
            const child = start(args)
            let output = ''
            child.stdout.on('data', (chunk) => (output += chunk))
            child.stderr.on('data', (chunk) => (output += chunk))
            child.on('close', (code) => resolve({ code, output, serial: output.match(/emulator-\d+|PHONE\d/)?.[0] }))
          })
      }
    }
  }
}

afterEach(() => {
  for (const base of temporary.splice(0)) {
    const dir = join(base, 'sdk', 'devices')
    for (const name of readdirSync(dir)) {
      try {
        process.kill(JSON.parse(readFileSync(join(dir, name), 'utf8')).pid)
      } catch {}
    }
    rmSync(base, { recursive: true, force: true })
  }
})
const print = ['--', process.execPath, '-e', 'console.log(process.env.ANDROID_SERIAL, process.env.API_URL, process.argv[1])', 'arg={ANDROID_SERIAL}']

test('并发启动时各用一台模拟器；重复启动不新增；关闭其一不影响其他', options, async () => {
  const box = sandbox()
  const repos = ['a', 'b', 'c', 'd'].map((name) => box.repo(name))
  const started = await Promise.all(repos.map((repo) => repo.run('start')))
  for (const { code, output } of started) assert.equal(code, 0, output)
  assert.equal(new Set(started.map(({ serial }) => serial)).size, 4)
  assert.equal((await repos[0].run('start')).serial, started[0].serial)
  assert.equal(box.devices().length, 4)
  assert.ok(box.devices().every(({ args }) => args.includes('-read-only') && args.includes('-no-window')))

  const { output } = await repos[1].run('exec', ...print)
  assert.equal(output.trim(), `${started[1].serial} http://127.0.0.1:20000 arg=${started[1].serial}`)
  assert.ok(box.devices().every(({ reverse }) => reverse.length === 10 && reverse.includes('tcp:20000')))
  assert.equal((await repos[0].run('stop')).code, 0)
  assert.equal(box.devices().length, 3)
  assert.equal((await repos[0].run('exec', ...print)).code, 1)
  assert.equal((await repos[0].run('stop')).code, 0)
  assert.equal((await repos[1].run('exec', ...print)).code, 0)
})

test('设备号被其他 Worktree 占用后，不对其执行命令也不关闭', options, async () => {
  const box = sandbox()
  const [mine, other] = [box.repo('mine'), box.repo('other')]
  const { serial } = await other.run('start')
  writeFileSync(join(mine.path, '.sdd-tmp/android.json'), JSON.stringify({ serial, pid: 2 ** 22 + 1 }))
  assert.equal((await mine.run('exec', ...print)).code, 1)
  assert.equal((await mine.run('stop')).code, 0)
  assert.equal(box.devices().length, 1)
  assert.notEqual((await mine.run('start')).serial, serial)
})

test('启动命令被中断后可继续等待，不重复启动；也能直接关闭', options, async () => {
  const box = sandbox()
  const repo = box.repo('a', 'slow')
  for (const next of ['start', 'stop']) {
    const interrupted = repo.spawn(['start'])
    while (box.devices().length === 0) await new Promise((done) => setTimeout(done, 20))
    interrupted.kill('SIGKILL')
    await new Promise((done) => interrupted.on('close', done))
    const [device] = box.devices()
    if (next === 'start') {
      setTimeout(() => box.change(device.port, (value) => (value.props['sys.boot_completed'] = '1')), 300)
      const resumed = await repo.run('start')
      assert.equal(resumed.serial, `emulator-${device.port}`, resumed.output)
      assert.equal(box.devices().length, 1)
    }
    assert.equal((await repo.run('stop')).code, 0)
    assert.equal(box.devices().length, 0)
  }
})

test('启动失败或开机超时会报告原因，且不留下进程', options, async () => {
  const box = sandbox()
  const broken = await box.repo('a', 'broken').run('start')
  assert.equal(broken.code, 1)
  assert.match(broken.output, /unknown AVD/)
  const slow = await box.repo('b', 'slow').run('start')
  assert.equal(slow.code, 1)
  assert.match(slow.output, /超时/)
  await new Promise((done) => setTimeout(done, 200))
  assert.equal(box.devices().length, 0)
})

test('--app 只接受由当前提交构建的应用', options, async () => {
  const box = sandbox()
  const repo = box.repo('a')
  const port = (await repo.run('start')).serial.replace('emulator-', '')
  const check = async (version) => {
    box.change(port, (value) => (value.version = version))
    return repo.run('exec', '--app', APP, ...print)
  }
  // 与规范 08 章 Gradle 片段使用同一命令
  const built = () => `1.2.0+${repo.git('describe', '--always', '--dirty', '--abbrev=10', '--exclude=*')}`
  repo.git('tag', 'v1.2.0')
  const first = built()
  assert.equal((await check(first)).code, 0)
  assert.match((await check(undefined)).output, /没有安装/)
  assert.equal((await check('1.2.0')).code, 1)

  writeFileSync(join(repo.path, 'new.kt'), 'code')
  assert.match((await check(first)).output, /未提交的改动/)
  repo.git('add', '-A')
  assert.match(built(), /-dirty$/)
  assert.equal((await check(built())).code, 1)
  repo.git('commit', '-q', '-m', 'change')
  assert.match((await check(first)).output, /重新构建/)
  assert.equal((await check(built())).code, 0)
  assert.equal((await repo.run('exec', '--app', 'x; rm', ...print)).code, 2)
})

test('命令失败返回 1；参数或环境错误返回 2', options, async () => {
  const box = sandbox()
  const repo = box.repo('a')
  await repo.run('start')
  assert.equal((await repo.run('exec', '--', process.execPath, '-e', 'process.exit(5)')).code, 1)
  for (const args of [[], ['boot'], ['exec'], ['stop', '--', 'x'], ['start', '--app', APP]]) assert.equal((await repo.run(...args)).code, 2)
  rmSync(join(repo.path, '.env.test'))
  assert.match((await repo.run('start')).output, /init-worktree-env/)
  assert.equal((await box.repo('b', '').run('start')).code, 2)
  box.env.ANDROID_HOME = join(repo.path, 'none')
  assert.equal((await box.repo('c').run('start')).code, 2)
  assert.ok(existsSync(repo.path))
})

const PHYSICAL = `ANDROID_APP_ID=${APP}`

test('真机：并发时各占一台，占满后拒绝；归还时卸载应用并恢复设置', options, async () => {
  const box = sandbox()
  box.register('# 测试机', 'PHONE1 # Pixel', '', 'PHONE2')
  box.phone('PHONE1', { packages: [APP, `${APP}.test`, 'com.other'] })
  box.phone('PHONE2')
  box.phone('PHONE3') // 已连接但未登记，任何时候都不能碰
  const untouched = box.read('PHONE3')
  const repos = ['a', 'b', 'c'].map((name, i) => box.repo(name, '', PHYSICAL, 20000 + i * 10))
  const started = await Promise.all(repos.map((repo) => repo.run('start')))
  assert.deepEqual(started.map(({ code }) => code).sort(), [0, 0, 1])
  const loser = started.findIndex(({ code }) => code === 1)
  assert.match(started[loser].output, /正被 .+ 使用/)
  const winners = started.flatMap(({ code, serial }, i) => (code === 0 ? [{ repo: repos[i], serial, port: 20000 + i * 10 }] : []))
  assert.deepEqual(winners.map(({ serial }) => serial).sort(), ['PHONE1', 'PHONE2'])
  assert.deepEqual(box.read('PHONE1').packages, ['com.other'])

  const [first, second] = winners
  assert.equal((await first.repo.run('start')).serial, first.serial)
  box.change(first.serial, (value) => (value.reverse = [])) // 模拟重连后转发丢失
  assert.match((await first.repo.run('exec', ...print)).output, new RegExp(`^${first.serial} .+ arg=${first.serial}`))
  assert.ok(box.read(first.serial).reverse.includes(`tcp:${first.port}`))
  assert.equal(box.read(first.serial).settings.window_animation_scale, '0')

  box.change(first.serial, (value) => value.packages.push(APP))
  assert.equal((await first.repo.run('stop')).code, 0)
  const returned = box.read(first.serial)
  assert.ok(!returned.packages.includes(APP))
  assert.deepEqual(returned.settings, { window_animation_scale: '1.0' })
  assert.deepEqual(returned.reverse, [])
  assert.equal((await second.repo.run('exec', ...print)).code, 0)
  assert.equal((await repos[loser].run('start')).serial, first.serial)
  assert.deepEqual(box.read('PHONE3'), untouched)
})

test('真机：占用者消失或拔线后，由下一个使用者接手并补做清理', options, async () => {
  const box = sandbox()
  box.register('PHONE1')
  box.phone('PHONE1')
  const deleted = box.repo('deleted', '', 'ANDROID_APP_ID=com.example.old')
  assert.equal((await deleted.run('start')).code, 0)
  box.change('PHONE1', (value) => value.packages.push('com.example.old'))
  rmSync(deleted.path, { recursive: true })

  const next = box.repo('next', '', PHYSICAL)
  assert.equal((await next.run('start')).code, 0)
  assert.deepEqual(box.read('PHONE1').packages, [])
  box.change('PHONE1', (value) => (value.state = 'offline'))
  for (const args of [['start'], ['exec', ...print]]) {
    const { code, output } = await next.run(...args)
    assert.equal(code, 1)
    assert.match(output, /断开/)
  }
  const stopped = await next.run('stop') // 不能因拔线而阻止删除 Worktree
  assert.equal(stopped.code, 0)
  assert.match(stopped.output, /未能清理/)

  box.change('PHONE1', (value) => (value.state = 'device'))
  const last = box.repo('last', '', PHYSICAL)
  assert.equal((await last.run('start')).code, 0)
  assert.equal((await next.run('exec', ...print)).code, 1)
  assert.equal((await last.run('stop')).code, 0)
  assert.deepEqual(box.read('PHONE1').settings, { window_animation_scale: '1.0' })
})

test('设备选择：未登记的真机不可用，指定方式优先于默认，占用期间不能更换', options, async () => {
  const box = sandbox()
  box.phone('PHONE1')
  box.phone('PHONE2')
  const repo = box.repo('a', 'sdd', PHYSICAL)
  assert.match((await repo.run('start')).serial, /^emulator-/) // 没有登记真机，默认用模拟器
  assert.match((await repo.run('start', '--device', 'physical')).output, /先执行 stop/)
  assert.equal((await repo.run('stop')).code, 0)
  assert.equal((await repo.run('start', '--device', 'physical')).code, 2)

  box.register('PHONE2')
  assert.equal((await repo.run('start', '--device', 'PHONE1')).code, 2)
  assert.equal((await repo.run('start')).serial, 'PHONE2')
  assert.equal((await repo.run('stop')).code, 0)
  box.env.ANDROID_DEVICE = 'emulator'
  assert.match((await repo.run('start')).serial, /^emulator-/)
  assert.equal((await repo.run('stop')).code, 0)
  assert.equal((await repo.run('start', '--device', 'PHONE2')).serial, 'PHONE2')
  assert.equal((await repo.run('stop')).code, 0)

  assert.equal((await repo.run('start', '--device', 'PHONE2', '--window')).code, 2)
  assert.equal((await box.repo('b').run('start', '--device', 'physical')).code, 2) // 缺少 ANDROID_APP_ID
  box.register('emulator-5554')
  assert.equal((await repo.run('start', '--device', 'physical')).code, 2)
})

test('真机：未授权、无法卸载或无法转发端口时不当作就绪', options, async () => {
  const box = sandbox()
  box.register('PHONE1')
  const repo = box.repo('a', '', PHYSICAL)
  box.phone('PHONE1', { state: 'unauthorized' })
  assert.match((await repo.run('start')).output, /unauthorized/)
  box.phone('PHONE1', { packages: [APP], locked: true })
  assert.match((await repo.run('start')).output, /无法从真机/)
  assert.equal((await repo.run('exec', ...print)).code, 1)
  box.phone('PHONE1', { noReverse: true })
  assert.match((await repo.run('start')).output, /转发/)
  assert.equal((await repo.run('exec', ...print)).code, 1)
  box.phone('PHONE1')
  assert.equal((await repo.run('start')).code, 0)
  assert.equal((await repo.run('exec', ...print)).code, 0)
})
