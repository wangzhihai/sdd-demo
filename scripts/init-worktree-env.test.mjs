// 运行: node --test scripts/init-worktree-env.test.mjs
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./init-worktree-env.mjs', import.meta.url))
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const temporary = []
const servers = []

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((done) => server.close(done))
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

function project({ ignore = '.env.test\n', template } = {}) {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'sdd-env-')))
  temporary.push(parent)
  const root = join(parent, 'main')
  mkdirSync(root)
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'test')
  git(root, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(root, '.gitignore'), ignore)
  if (template) writeFileSync(join(root, '.env.test.template'), template)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')
  return {
    root,
    worktree(name) {
      const path = join(parent, name)
      git(root, 'worktree', 'add', '-q', '--detach', path)
      return path
    }
  }
}

const run = (cwd, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env, encoding: 'utf8' })
function init(cwd, ...args) {
  const result = run(cwd, ...args)
  assert.equal(result.status, 0, result.stderr)
  return read(cwd)
}
const read = (cwd) =>
  Object.fromEntries(
    readFileSync(join(cwd, '.env.test'), 'utf8').split('\n').filter((line) => /^\w+=/.test(line)).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  )
const listen = (port, host) =>
  new Promise((done, fail) => {
    const server = createServer().once('error', fail)
    server.listen(port, host, () => done(servers.push(server)))
  })

test('各 Worktree 的端口、库名、前缀与浏览器目录互不相同，且不产生 Git 改动', () => {
  const repo = project()
  const paths = [repo.root, repo.worktree('req-001-coupon'), repo.worktree('req-001-coupon-be')]
  const all = paths.map((path) => init(path))
  for (const key of ['SDD_PORT_BASE', 'TEST_DB_NAME', 'REDIS_KEY_PREFIX', 'BROWSER_PROFILE_DIR']) {
    assert.equal(new Set(all.map((values) => values[key])).size, 3, key)
  }
  assert.match(all[1].TEST_DB_NAME, /^test_req_001_coupon_[0-9a-f]{8}$/)
  assert.equal(Number(all[1].FRONTEND_PORT), Number(all[1].BACKEND_PORT) + 1)
  assert.ok(existsSync(all[1].BROWSER_PROFILE_DIR))
  for (const path of paths) assert.equal(git(path, 'status', '--porcelain'), '')
})

test('重复执行保持不变，服务运行中也不换端口；删除后重建库名不变', async () => {
  const repo = project()
  const first = init(repo.root)
  await listen(Number(first.BACKEND_PORT), '127.0.0.1')
  assert.deepEqual(init(repo.root), first)
  rmSync(join(repo.root, '.env.test'))
  const rebuilt = init(repo.root)
  assert.equal(rebuilt.TEST_DB_NAME, first.TEST_DB_NAME)
  assert.notEqual(rebuilt.SDD_PORT_BASE, first.SDD_PORT_BASE)
})

test('端口段中任一端口被占用时换段，含只监听通配地址的情况', async () => {
  for (const host of ['127.0.0.1', '0.0.0.0']) {
    const repo = project()
    const first = init(repo.root)
    rmSync(join(repo.root, '.env.test'))
    await listen(Number(first.SDD_PORT_BASE) + 9, host)
    assert.notEqual(init(repo.root).SDD_PORT_BASE, first.SDD_PORT_BASE)
  }
})

test('不使用其他 Worktree 已登记的端口段，即使其服务未启动', () => {
  const repo = project()
  const other = repo.worktree('other')
  const mine = init(repo.root)
  const theirs = init(other)
  const path = join(other, '.env.test')
  writeFileSync(path, readFileSync(path, 'utf8').replaceAll(theirs.SDD_PORT_BASE, mine.SDD_PORT_BASE))
  assert.notEqual(init(repo.root).SDD_PORT_BASE, mine.SDD_PORT_BASE)
})

test('从其他 Worktree 复制或链接来的文件会重新生成，且不改动原文件', () => {
  const repo = project()
  const original = init(repo.root)
  for (const [name, place] of [['copied', copyFileSync], ['linked', symlinkSync]]) {
    const path = repo.worktree(name)
    place(join(repo.root, '.env.test'), join(path, '.env.test'))
    const refused = run(path, '--clean', '--', process.execPath, '-e', '0')
    assert.equal(refused.status, 2)
    assert.match(refused.stderr, /属于其他 Worktree/)
    assert.notEqual(init(path).TEST_DB_NAME, original.TEST_DB_NAME)
  }
  assert.deepEqual(read(repo.root), original)
})

test('不覆盖也不清理手写的 .env.test', () => {
  const repo = project()
  writeFileSync(join(repo.root, '.env.test'), 'DATABASE_URL=mine\n')
  assert.equal(run(repo.root).status, 2)
  assert.equal(run(repo.root, '--clean').status, 2)
  assert.equal(readFileSync(join(repo.root, '.env.test'), 'utf8'), 'DATABASE_URL=mine\n')
})

test('.env.test 未被忽略时拒绝生成', () => {
  const repo = project({ ignore: 'node_modules\n' })
  const result = run(repo.root)
  assert.equal(result.status, 2)
  assert.match(result.stderr, /\.gitignore/)
  assert.equal(git(repo.root, 'status', '--porcelain'), '')
})

test('模板可引用生成的变量；修改模板后重新生成但端口不变', () => {
  const repo = project({ template: 'DATABASE_URL=postgres://test:test@127.0.0.1:5432/{{TEST_DB_NAME}}\nMOCK_PORT={{PORT_2}}\n' })
  const values = init(repo.root)
  assert.equal(values.DATABASE_URL, `postgres://test:test@127.0.0.1:5432/${values.TEST_DB_NAME}`)
  assert.equal(Number(values.MOCK_PORT), Number(values.SDD_PORT_BASE) + 2)
  writeFileSync(join(repo.root, '.env.test.template'), 'NEW=1\n')
  const updated = init(repo.root)
  assert.deepEqual([updated.NEW, updated.DATABASE_URL, updated.SDD_PORT_BASE], ['1', undefined, values.SDD_PORT_BASE])
  for (const bad of ['A={{TYPO}}\n', 'A={{constructor}}\n', 'TEST_DB_NAME=prod\n']) {
    writeFileSync(join(repo.root, '.env.test.template'), bad)
    assert.equal(run(repo.root).status, 2, bad)
  }
  assert.deepEqual(read(repo.root), updated)
})

test('命令能读取变量；失败时退出码为 1，并保留文件以便清理', () => {
  const repo = project({ template: 'URL="db/{{TEST_DB_NAME}}"\n' })
  const print = ['--', process.execPath, '-e', 'console.log("got", process.env.URL)']
  const created = run(repo.root, ...print)
  const { TEST_DB_NAME } = read(repo.root)
  assert.match(created.stdout, new RegExp(`got db/${TEST_DB_NAME}\\n`))
  assert.equal(run(repo.root, '--', process.execPath, '-e', 'process.exit(3)').status, 1)
  assert.equal(run(repo.root, '--clean', '--', process.execPath, '-e', 'process.exit(3)').status, 1)
  assert.ok(existsSync(join(repo.root, '.env.test')))

  const cleaned = run(repo.root, '--clean', ...print)
  assert.equal(cleaned.status, 0)
  assert.match(cleaned.stdout, new RegExp(`got db/${TEST_DB_NAME}\\n`))
  assert.ok(!existsSync(join(repo.root, '.env.test')) && !existsSync(join(repo.root, '.sdd-tmp')))
  assert.equal(run(repo.root, '--clean').status, 0)
  assert.equal(run(repo.root, '--clean', ...print).status, 2) // 不能用缺失的变量执行删库
})

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function until(check, timeout = 5_000) {
  for (const deadline = Date.now() + timeout; Date.now() < deadline; await new Promise((done) => setTimeout(done, 20))) {
    const value = check()
    if (value) return value
  }
  assert.fail('等待超时')
}
// 模拟 npm start：命令再启动一层 sh，真正的服务是孙进程。
async function startService(cwd, service, ...options) {
  writeFileSync(join(cwd, 'service.mjs'), `import { writeFileSync } from 'node:fs'
${service}
writeFileSync('pid', String(process.pid))
setInterval(() => {}, 1000)
`)
  const wrapper = `require('node:child_process').spawn('sh', ['-c', '"$0" service.mjs; true', process.execPath], { stdio: 'inherit' })`
  const child = spawn(process.execPath, [SCRIPT, ...options, '--', process.execPath, '-e', wrapper], { cwd, env, stdio: 'ignore' })
  const exited = new Promise((done) => child.once('exit', (code, signal) => done({ code, signal })))
  const pid = Number(await until(() => existsSync(join(cwd, 'pid')) && readFileSync(join(cwd, 'pid'), 'utf8')))
  return { child, exited, pid }
}

test('停止脚本时，命令启动的整棵进程树一起停止', { skip: process.platform === 'win32' }, async () => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    const { root } = project()
    const { child, exited, pid } = await startService(root, '')
    child.kill(signal)
    assert.deepEqual(await exited, { code: 1, signal: null }, signal)
    const left = alive(pid)
    if (left) process.kill(pid, 'SIGKILL')
    assert.equal(left, false, signal)
  }
})

test('服务有时间自行收尾；忽略停止信号时会被强制结束', { skip: process.platform === 'win32' }, async () => {
  const graceful = project().root
  const first = await startService(graceful, `process.on('SIGTERM', () => setTimeout(() => { writeFileSync('done', ''); process.exit(0) }, 300))`)
  first.child.kill('SIGTERM')
  await first.exited
  assert.ok(existsSync(join(graceful, 'done')))

  const stubborn = await startService(project().root, `process.on('SIGTERM', () => {})`)
  stubborn.child.kill('SIGTERM')
  await stubborn.exited
  const left = alive(stubborn.pid)
  if (left) process.kill(stubborn.pid, 'SIGKILL')
  assert.equal(left, false)
})

test('清理命令被中途停止时，保留 .env.test 以便重试', { skip: process.platform === 'win32' }, async () => {
  const { root } = project()
  init(root)
  const { child, exited } = await startService(root, `process.on('SIGTERM', () => process.exit(0))`, '--clean')
  child.kill('SIGTERM')
  assert.equal((await exited).code, 1)
  assert.ok(existsSync(join(root, '.env.test')))
})

test('目录名含中文、空格或过长时库名仍合法', () => {
  const repo = project()
  for (const name of ['优惠券', 'req 001 (x)', `req-${'a'.repeat(100)}`]) {
    const values = init(repo.worktree(name))
    assert.match(values.TEST_DB_NAME, /^test_[a-z0-9_]{1,50}$/)
    assert.doesNotMatch(values.TEST_DB_NAME, /__/)
  }
})

test('参数错误与非 Git 目录返回 2', () => {
  const repo = project()
  assert.equal(run(repo.root, '--unknown').status, 2)
  assert.equal(run(repo.root, 'positional').status, 2)
  assert.equal(run(repo.root, '--').status, 2)
  const outside = mkdtempSync(join(tmpdir(), 'sdd-none-'))
  temporary.push(outside)
  assert.equal(run(outside).status, 2)
})
