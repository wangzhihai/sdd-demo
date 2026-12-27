#!/usr/bin/env node
// 创建 / 删除当前 Worktree 的 PostgreSQL 测试库，并清理其 Redis 键（规范 v2.1 第 04 章第 3 节）。需要 psql，无第三方依赖。
import { spawnSync } from 'node:child_process'
import { connect } from 'node:net'

const USAGE = `用法（通过 init-worktree-env.mjs 调用，以取得 .env.test 中的变量）:

  node scripts/init-worktree-env.mjs -- node scripts/test-db.mjs create [-- <迁移命令>]
  node scripts/init-worktree-env.mjs --clean -- node scripts/test-db.mjs drop

  create   测试库不存在时创建，已存在时保留数据；随后执行迁移命令
  drop     断开残留连接并删除测试库；设置了 REDIS_URL 时，一并删除 REDIS_KEY_PREFIX 下的键

读取: SDD_ENV_ID TEST_DB_NAME DATABASE_URL，可选 REDIS_URL REDIS_KEY_PREFIX
要求: PostgreSQL 13+，测试账号有 CREATEDB 权限
退出码: 0 成功；1 数据库、Redis 或迁移命令失败；2 参数错误或安全检查未通过（不会连接数据库）`

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const TIMEOUT_SECONDS = 10

class UsageError extends Error {}

function localUrl(name, protocols, defaultPort) {
  let url
  try {
    url = new URL(process.env[name])
  } catch {
    throw new UsageError(`${name} 缺失或格式不正确`)
  }
  // 错误信息不输出完整地址，避免泄露密码。
  if (!protocols.includes(url.protocol)) throw new UsageError(`${name} 只支持 ${protocols.join(' ')}`)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (!LOCAL_HOSTS.has(host)) throw new UsageError(`${name} 指向 ${host || '（空）'}，只允许本机测试服务`)
  return {
    host,
    port: url.port || defaultPort,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    path: decodeURIComponent(url.pathname.slice(1)),
    params: url.searchParams
  }
}

// 所有校验都在连接之前完成：库名必须属于当前 Worktree，地址必须是本机。
function loadTarget() {
  const { SDD_ENV_ID: id, TEST_DB_NAME: database, REDIS_KEY_PREFIX: prefix } = process.env
  if (!id || database !== `test_${id}` || !/^test_[a-z0-9_]{1,58}$/.test(database)) {
    throw new UsageError('TEST_DB_NAME 不是本 Worktree 的测试库；请通过 init-worktree-env.mjs 调用本脚本')
  }
  const postgres = localUrl('DATABASE_URL', ['postgresql:', 'postgres:'], '5432')
  if (postgres.path !== database) throw new UsageError(`DATABASE_URL 中的库名与 TEST_DB_NAME（${database}）不一致`)
  if (!postgres.user) throw new UsageError('DATABASE_URL 缺少用户名')
  // 这些参数会让其他客户端改连别处，使上面的地址检查失去意义。
  const redirect = ['host', 'hostaddr', 'port', 'dbname', 'service'].find((key) => postgres.params.has(key))
  if (redirect) throw new UsageError(`DATABASE_URL 不能包含 ${redirect} 参数`)

  let redis
  if (process.env.REDIS_URL) {
    if (prefix !== `${database}:`) throw new UsageError('REDIS_KEY_PREFIX 不属于本 Worktree')
    redis = { ...localUrl('REDIS_URL', ['redis:'], '6379'), prefix }
    if (!/^\d*$/.test(redis.path)) throw new UsageError('REDIS_URL 的库编号不正确')
  }
  return { database, postgres, redis }
}

function psql({ host, port, user, password }, sql) {
  // 去掉继承的 PG* 变量：PGHOSTADDR、PGSERVICE 等会改变实际连接目标。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key)))
  env.PGCONNECT_TIMEOUT = String(TIMEOUT_SECONDS)
  if (password) env.PGPASSWORD = password
  const args = ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', host, '-p', port, '-U', user, '-d', 'postgres', '-c', sql]
  const result = spawnSync('psql', args, { env, encoding: 'utf8' })
  if (result.error?.code === 'ENOENT') throw new Error('找不到 psql，请安装 PostgreSQL 客户端')
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`PostgreSQL：${result.stderr.trim()}`)
  return result.stdout.trim()
}

// 解析一条 Redis 回复；数据不完整时返回 undefined。使用 latin1 以保留键的原始字节。
function parseReply(text, at = 0) {
  const end = text.indexOf('\r\n', at)
  if (end < 0) return undefined
  const head = text.slice(at + 1, end)
  let next = end + 2
  switch (text[at]) {
    case '+':
    case ':':
      return { value: head, next }
    case '-':
      return { error: head, next }
    case '$': {
      const length = Number(head)
      if (length < 0) return { value: null, next }
      return text.length < next + length + 2 ? undefined : { value: text.slice(next, next + length), next: next + length + 2 }
    }
    case '*': {
      const value = []
      for (let i = 0; i < Number(head); i++) {
        const item = parseReply(text, next)
        if (!item) return undefined
        value.push(item.value)
        next = item.next
      }
      return { value, next }
    }
    default:
      return { error: '无法识别的回复', next }
  }
}

async function deleteRedisKeys({ host, port, user, password, path, prefix }) {
  const socket = connect({ host, port: Number(port) })
  socket.setEncoding('latin1')
  let buffer = ''
  let waiting
  const settle = (error, value) => {
    const pending = waiting
    waiting = undefined
    if (error) pending?.reject(new Error(`Redis：${error}`))
    else pending?.resolve(value)
  }
  socket.setTimeout(TIMEOUT_SECONDS * 1000, () => socket.destroy(new Error('连接或响应超时')))
  socket.on('error', (error) => settle(error.message || error.code))
  socket.on('close', () => settle('连接已关闭'))
  socket.on('data', (chunk) => {
    buffer += chunk
    const reply = parseReply(buffer)
    if (!reply) return
    buffer = buffer.slice(reply.next)
    settle(reply.error, reply.value)
  })
  const send = (...args) =>
    new Promise((resolve, reject) => {
      if (socket.destroyed) return reject(new Error('Redis：连接已关闭'))
      waiting = { resolve, reject }
      socket.write(`*${args.length}\r\n${args.map((arg) => `$${arg.length}\r\n${arg}\r\n`).join('')}`, 'latin1')
    })
  const bytes = (text) => Buffer.from(text, 'utf8').toString('latin1')

  try {
    if (password) await send('AUTH', ...(user ? [bytes(user)] : []), bytes(password))
    if (path) await send('SELECT', path)
    let deleted = 0
    let cursor = '0'
    do {
      const [next, keys] = await send('SCAN', cursor, 'MATCH', `${prefix}*`, 'COUNT', '500')
      // 再核对一次前缀，不依赖服务端的匹配结果。
      const own = keys.filter((key) => key.startsWith(prefix))
      if (own.length) deleted += Number(await send('DEL', ...own))
      cursor = next
    } while (cursor !== '0')
    return deleted
  } finally {
    socket.destroy()
  }
}

function create({ database, postgres }, command) {
  const exists = psql(postgres, `SELECT 1 FROM pg_database WHERE datname = '${database}'`) === '1'
  if (!exists) psql(postgres, `CREATE DATABASE "${database}"`)
  console.log(exists ? `测试库已存在，保留数据：${database}` : `已创建测试库 ${database}`)
  if (command.length === 0) return
  const result = spawnSync(command[0], command.slice(1), { stdio: 'inherit' })
  if (result.error) throw new Error(`无法执行 ${command[0]}：${result.error.message}`)
  if (result.status !== 0) throw new Error(`迁移命令失败，退出码 ${result.status ?? result.signal}`)
}

async function drop({ database, postgres, redis }) {
  psql(postgres, `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
  console.log(`已删除测试库 ${database}`)
  if (redis) console.log(`已删除 ${await deleteRedisKeys(redis)} 个 Redis 键（${redis.prefix}*）`)
}

try {
  const [action, separator, ...command] = process.argv.slice(2)
  if (action === '--help' || action === '-h') {
    console.log(USAGE)
  } else {
    if (!['create', 'drop'].includes(action)) throw new UsageError('须指定 create 或 drop')
    if (separator !== undefined && (separator !== '--' || command.length === 0 || action === 'drop')) {
      throw new UsageError('参数不正确：只有 create 可以在 -- 之后附带迁移命令')
    }
    const target = loadTarget()
    if (action === 'create') create(target, command)
    else await drop(target)
  }
} catch (error) {
  const usage = error instanceof UsageError
  console.error(usage ? `${error.message}\n\n${USAGE}` : error.message)
  process.exitCode = usage ? 2 : 1
}
