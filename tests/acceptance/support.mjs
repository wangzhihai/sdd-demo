import { execFile, spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import pg from 'pg'
import { required } from '../../src/env.mjs'

// 启动真实服务进程；端口 0 由系统分配。db 是测试自己的连接池，与服务的连接池相互独立。
// name 写入服务连接的 application_name，用来在 pg_stat_activity 中找到该服务的连接。
export async function startServer(name = 'req002-server', databaseUrl = required('DATABASE_URL')) {
  const child = spawn(process.execPath, ['src/server.mjs'], {
    env: { ...process.env, DATABASE_URL: databaseUrl, BACKEND_PORT: '0', PGAPPNAME: name }, stdio: ['ignore', 'pipe', 'inherit']
  })
  const exited = new Promise((resolve) => child.once('exit', resolve))
  const base = await new Promise((resolve, reject) => {
    let output = ''
    child.stdout.on('data', (chunk) => {
      output += chunk
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+/)
      if (match) resolve(match[0])
    })
    child.once('exit', (code) => reject(new Error(`服务提前退出，退出码 ${code}`)))
  })
  const db = new pg.Pool({ connectionString: databaseUrl })

  async function raw(method, path, body) {
    const response = await fetch(base + path, { method, body, signal: AbortSignal.timeout(15_000) })
    return { status: response.status, body: await response.json() }
  }
  const call = (method, path, body) => raw(method, path, body === undefined ? undefined : JSON.stringify(body))
  const claim = (id, memberId) => call('POST', `/coupons/${id}/claims`, { memberId })
  const cancel = (id, memberId) => call('POST', `/coupons/${id}/claims/cancel`, { memberId })

  async function coupon(stock, members = []) {
    const created = await call('POST', '/coupons', { name: 'REQ-002 验收', stock })
    assert.equal(created.status, 201)
    for (const member of members) assert.equal((await claim(created.body.id, member)).status, 201)
    return created.body.id
  }

  // 直接读库：返回领取会员，同时核对 claimed = 领取记录数，且 0 <= claimed <= stock。
  async function membersOf(id) {
    const { rows: [row] } = await db.query(
      `SELECT stock, claimed, ARRAY(SELECT member_id FROM claims WHERE coupon_id = c.id ORDER BY member_id COLLATE "C") AS members
         FROM coupons c WHERE id = $1`, [id])
    assert.equal(row.claimed, row.members.length, `claimed=${row.claimed}，领取记录=${row.members.length}`)
    assert.ok(row.claimed >= 0 && row.claimed <= row.stock, `claimed=${row.claimed} 超出 0..${row.stock}`)
    return row.members
  }

  async function stop() {
    await db.end()
    child.kill()
    await exited
  }
  return { child, db, raw, call, claim, cancel, coupon, membersOf, stop }
}

// 在同一 PostgreSQL 上另建一个独立数据库并执行真实迁移，供需要断言“全部优惠券”的用例使用。
// 库名由当前 Worktree 的测试库派生；上次异常退出残留的同名库会先被删除。
export async function createDatabase(suffix) {
  const url = new URL(required('DATABASE_URL'))
  const name = `${decodeURIComponent(url.pathname.slice(1))}_${suffix}`
  url.pathname = `/${name}`
  async function admin(...statements) {
    const client = new pg.Client({ connectionString: required('DATABASE_URL') })
    await client.connect()
    try {
      for (const statement of statements) await client.query(statement)
    } finally {
      await client.end()
    }
  }
  const drop = () => admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
  await drop()
  await admin(`CREATE DATABASE "${name}" TEMPLATE template0`)
  try {
    await promisify(execFile)(process.execPath, ['db/migrate.mjs'], { env: { ...process.env, DATABASE_URL: url.href } })
  } catch (error) {
    await drop()
    throw error
  }
  return { url: url.href, drop }
}

// 等到恰好有 count 个连接在等锁，用来固定并发交错顺序。
export async function waitForBlocked(db, count) {
  const deadline = Date.now() + 5_000
  for (;;) {
    const { rows } = await db.query(
      `SELECT pid, query FROM pg_stat_activity
        WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`)
    if (rows.length === count) return rows
    if (Date.now() > deadline) throw new Error(`等锁连接数为 ${rows.length}，预期 ${count}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
