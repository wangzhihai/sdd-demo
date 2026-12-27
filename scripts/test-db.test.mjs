// 运行: node --test scripts/test-db.test.mjs
// PostgreSQL 用例会在临时目录启动独立实例，不连接已有数据库；找不到服务端程序时跳过。
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./test-db.mjs', import.meta.url))
const INIT = fileURLToPath(new URL('./init-worktree-env.mjs', import.meta.url))
const NAME = 'test_req_001_1a2b3c4d'
const temporary = mkdtempSync(join(tmpdir(), 'sdd-db-'))

const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PG|REDIS_|DATABASE_URL|TEST_DB_|SDD_)/.test(key)))
const variables = (port, extra = {}) => ({
  ...base,
  SDD_ENV_ID: NAME.slice(5),
  TEST_DB_NAME: NAME,
  REDIS_KEY_PREFIX: `${NAME}:`,
  DATABASE_URL: `postgresql://test:p%40ss@127.0.0.1:${port}/${NAME}`,
  ...extra
})

function run(args, env, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, ...options })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.on('close', (code) => resolve({ code, output }))
  })
}
const db = (env, ...args) => run([SCRIPT, ...args], env)

function findServer() {
  const root = '/usr/lib/postgresql'
  const candidates = existsSync(root) ? readdirSync(root).sort((a, b) => b - a).map((version) => join(root, version, 'bin')) : []
  try {
    candidates.unshift(execFileSync('pg_config', ['--bindir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())
  } catch {}
  return candidates.find((bin) => existsSync(join(bin, 'initdb')) && existsSync(join(bin, 'pg_ctl')))
}
const freePort = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

const bin = process.getuid?.() === 0 ? undefined : findServer()
const needsPostgres = { skip: bin ? false : '没有可用的 PostgreSQL 服务端程序' }
const data = join(temporary, 'data')
let port
const admin = (sql, database = 'postgres') =>
  execFileSync('psql', ['-X', '-qAt', '-h', '127.0.0.1', '-p', port, '-U', 'admin', '-d', database, '-c', sql], { env: { ...base, PGPASSWORD: 'admin' }, encoding: 'utf8' }).trim()

before(async () => {
  if (!bin) return
  port = String(await freePort())
  writeFileSync(join(temporary, 'pw'), 'admin')
  execFileSync(join(bin, 'initdb'), ['-D', data, '-U', 'admin', '-A', 'scram-sha-256', `--pwfile=${join(temporary, 'pw')}`, '--no-sync'], { stdio: 'ignore' })
  execFileSync(join(bin, 'pg_ctl'), ['-D', data, '-w', '-l', join(temporary, 'log'), '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off`, 'start'], { stdio: 'ignore' })
  admin("CREATE ROLE test LOGIN CREATEDB PASSWORD 'p@ss'")
})
after(() => {
  if (bin && existsSync(join(data, 'postmaster.pid'))) execFileSync(join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', 'stop'], { stdio: 'ignore' })
  rmSync(temporary, { recursive: true, force: true })
})

test('不安全的目标一律拒绝，且不会调用 psql', { skip: process.platform === 'win32' }, async () => {
  const fake = join(temporary, 'fake')
  mkdirSync(fake)
  writeFileSync(join(fake, 'psql'), `#!/bin/sh\necho called >> '${join(fake, 'calls')}'\n`)
  chmodSync(join(fake, 'psql'), 0o755)
  const url = (host, name = NAME, rest = '') => `postgresql://test:secret@${host}/${name}${rest}`
  const bad = {
    生产库名: { TEST_DB_NAME: 'orders', SDD_ENV_ID: 'orders' },
    其他需求的库: { TEST_DB_NAME: 'test_other_1a2b3c4d' },
    缺少标识: { SDD_ENV_ID: '' },
    注入: { SDD_ENV_ID: 'x"; DROP', TEST_DB_NAME: 'test_x"; DROP' },
    远程地址: { DATABASE_URL: url('db.example.com') },
    多个地址: { DATABASE_URL: url('127.0.0.1,db.example.com') },
    地址参数: { DATABASE_URL: url('127.0.0.1', NAME, '?host=db.example.com') },
    地址里的库名不同: { DATABASE_URL: url('127.0.0.1', 'orders') },
    其他数据库: { DATABASE_URL: `mysql://test:secret@127.0.0.1/${NAME}` },
    缺少地址: { DATABASE_URL: '' },
    远程Redis: { REDIS_URL: 'redis://cache.example.com' },
    Redis前缀不符: { REDIS_URL: 'redis://127.0.0.1', REDIS_KEY_PREFIX: 'prod:' }
  }
  for (const [name, extra] of Object.entries(bad)) {
    for (const action of ['create', 'drop']) {
      const env = { ...variables(1, extra), PATH: `${fake}${delimiter}${process.env.PATH}` }
      const { code, output } = await db(env, action)
      assert.equal(code, 2, `${name} ${action}: ${output}`)
      assert.doesNotMatch(output, /secret/)
    }
  }
  for (const args of [[], ['reset'], ['create', 'x'], ['create', '--'], ['drop', '--', 'x']]) {
    assert.equal((await db(variables(1), ...args)).code, 2)
  }
  assert.ok(!existsSync(join(fake, 'calls')))
})

test('建库可重复执行并保留数据；删库会断开残留连接', needsPostgres, async () => {
  const env = variables(port)
  const migrate = ['--', process.execPath, '-e', 'console.log("migrate", process.env.DATABASE_URL.split("/").pop())']
  const created = await db(env, 'create', ...migrate)
  assert.equal(created.code, 0, created.output)
  assert.match(created.output, new RegExp(`migrate ${NAME}`))
  admin('CREATE TABLE kept (id int)', NAME)
  assert.match((await db(env, 'create')).output, /已存在，保留数据/)
  assert.equal(admin("SELECT count(*) FROM pg_tables WHERE tablename = 'kept'", NAME), '1')
  assert.equal((await db(env, 'create', '--', process.execPath, '-e', 'process.exit(3)')).code, 1)

  const leftover = spawn('psql', ['-X', '-h', '127.0.0.1', '-p', port, '-U', 'test', '-d', NAME, '-c', 'SELECT pg_sleep(60)'], { env: { ...base, PGPASSWORD: 'p@ss' }, stdio: 'ignore' })
  while (admin(`SELECT count(*) FROM pg_stat_activity WHERE datname = '${NAME}' AND usename = 'test'`) === '0') await new Promise((done) => setTimeout(done, 50))
  const dropped = await db(env, 'drop')
  leftover.kill()
  assert.equal(dropped.code, 0, dropped.output)
  assert.equal(admin(`SELECT count(*) FROM pg_database WHERE datname = '${NAME}'`), '0')
  assert.equal((await db(env, 'drop')).code, 0) // 重复删除不报错
})

test('忽略继承的 PG 变量；密码错误或服务不可用时返回 1 且不泄露密码', needsPostgres, async () => {
  const redirected = await db(variables(port, { PGHOSTADDR: '192.0.2.1', PGSERVICE: 'prod', PGOPTIONS: '-c bad' }), 'create')
  assert.equal(redirected.code, 0, redirected.output)
  await db(variables(port), 'drop')
  for (const target of [`test:wrong-secret@127.0.0.1:${port}`, 'test:wrong-secret@127.0.0.1:1']) {
    const { code, output } = await db(variables(port, { DATABASE_URL: `postgresql://${target}/${NAME}` }), 'create')
    assert.equal(code, 1)
    assert.doesNotMatch(output, /wrong-secret/)
  }
})

test('两个 Worktree 并发初始化，清理其一不影响另一个', needsPostgres, async () => {
  const env = { ...base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  const root = join(temporary, 'repo')
  const git = (...args) => execFileSync('git', args, { cwd: root, env, stdio: 'ignore' })
  mkdirSync(root)
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'test')
  git('config', 'user.email', 'test@example.com')
  // 不读取项目中的模板：接入后其内容会改变，可能指向项目实际使用的数据库。
  writeFileSync(join(root, '.env.test.template'), `DATABASE_URL=postgresql://test:p%40ss@127.0.0.1:${port}/{{TEST_DB_NAME}}\n`)
  writeFileSync(join(root, '.gitignore'), '.env.test\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  const trees = ['req-001-a', 'req-002-b'].map((name) => join(temporary, name))
  for (const tree of trees) git('worktree', 'add', '-q', '--detach', tree)

  const results = await Promise.all(trees.map((cwd) => run([INIT, '--', process.execPath, SCRIPT, 'create'], env, { cwd })))
  for (const { code, output } of results) assert.equal(code, 0, output)
  const list = () => admin("SELECT datname FROM pg_database WHERE datname LIKE 'test\\_req%' ORDER BY 1").split('\n')
  const [first, second] = list()
  const cleaned = await run([INIT, '--clean', '--', process.execPath, SCRIPT, 'drop'], env, { cwd: trees[0] })
  assert.equal(cleaned.code, 0, cleaned.output)
  assert.match(first, /^test_req_001_a_/)
  assert.deepEqual(list(), [second])
})

test('只删除本 Worktree 前缀下的 Redis 键，支持分片回复与认证', needsPostgres, async () => {
  const keys = new Set([`${NAME}:a`, `${NAME}:用户`, `${NAME}0:x`, 'prod:a'].map((key) => Buffer.from(key).toString('latin1')))
  const seen = []
  const bulk = (text) => `$${text.length}\r\n${text}\r\n`
  const server = createServer((socket) => {
    socket.setEncoding('latin1')
    socket.on('data', (chunk) => {
      const [name, ...args] = chunk.split('\r\n').filter((_, index) => index > 0 && index % 2 === 0)
      seen.push(name)
      let reply = '+OK\r\n'
      if (name === 'AUTH' && args.at(-1) !== 'pw') reply = '-WRONGPASS invalid\r\n'
      if (name === 'SCAN') reply = `*2\r\n${bulk(args[0] === '0' ? '7' : '0')}*${keys.size}\r\n${[...keys].map(bulk).join('')}` // 故意不按 MATCH 过滤
      if (name === 'DEL') reply = `:${args.filter((key) => keys.delete(key)).length}\r\n`
      const half = Math.ceil(reply.length / 2)
      socket.write(reply.slice(0, half), 'latin1')
      setTimeout(() => socket.write(reply.slice(half), 'latin1'), 5)
    })
    socket.on('error', () => {})
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const redisPort = server.address().port
  const url = (password) => ({ REDIS_URL: `redis://:${password}@127.0.0.1:${redisPort}/2` })
  const ok = await db(variables(port, url('pw')), 'drop')
  assert.equal(ok.code, 0, ok.output)
  assert.match(ok.output, /已删除 2 个 Redis 键/)
  assert.deepEqual([...keys], [`${NAME}0:x`, 'prod:a'])
  assert.deepEqual(seen.slice(0, 3), ['AUTH', 'SELECT', 'SCAN'])
  assert.equal((await db(variables(port, url('bad')), 'drop')).code, 1)
  await new Promise((done) => server.close(done))
  assert.equal((await db(variables(port, url('pw')), 'drop')).code, 1) // 服务不可用时不能当作已清理
})
