import { createServer } from 'node:http'
import { claimsInput, couponInput, InputError, listInput, memberInput } from './validate.mjs'

async function readJson(request) {
  let text = ''
  for await (const chunk of request) text += chunk
  try {
    return JSON.parse(text || '{}')
  } catch {
    throw new InputError('请求体不是合法的 JSON')
  }
}

const findCoupon = async (db, id) =>
  (await db.query('SELECT id, name, stock, claimed FROM coupons WHERE id = $1', [id])).rows[0]

// 领取：扣减与写入领取记录在同一事务内，由数据库保证不超发、不重复。
async function claim(pool, id, memberId) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const updated = await client.query(
      'UPDATE coupons SET claimed = claimed + 1 WHERE id = $1 AND claimed < stock RETURNING id', [id])
    if (updated.rowCount === 0) {
      await client.query('ROLLBACK')
      return (await findCoupon(client, id)) ? [409, { error: '已领完' }] : [404, { error: '优惠券不存在' }]
    }
    await client.query('INSERT INTO claims (coupon_id, member_id) VALUES ($1, $2)', [id, memberId])
    await client.query('COMMIT')
    return [201, { couponId: id, memberId }]
  } catch (error) {
    await client.query('ROLLBACK')
    if (error.code === '23505') return [409, { error: '已领取过' }]
    throw error
  } finally {
    client.release()
  }
}

async function cancelClaim(pool, id, memberId) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    // 与领取保持相同的加锁顺序，先锁 coupons，再操作 claims。
    const coupon = await client.query('SELECT id FROM coupons WHERE id = $1 FOR UPDATE', [id])
    if (coupon.rowCount === 0) {
      await client.query('ROLLBACK')
      return [404, { error: '优惠券不存在' }]
    }
    const deleted = await client.query(
      'DELETE FROM claims WHERE coupon_id = $1 AND member_id = $2', [id, memberId])
    if (deleted.rowCount === 0) {
      await client.query('ROLLBACK')
      return [404, { error: '未领取' }]
    }
    await client.query('UPDATE coupons SET claimed = claimed - 1 WHERE id = $1', [id])
    await client.query('COMMIT')
    return [200, { couponId: id, memberId }]
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function listCoupons(pool, { page, pageSize, available }) {
  // 同一快照内独立统计总数，越界时也能返回正确的 total。
  const { rows } = await pool.query(`
    WITH filtered AS (
      SELECT id, name, stock, claimed FROM coupons WHERE NOT $1::boolean OR claimed < stock
    ), paged AS (
      SELECT * FROM filtered ORDER BY id DESC LIMIT $2 OFFSET $3
    )
    SELECT (SELECT count(*)::int FROM filtered) AS total,
           COALESCE(json_agg(paged ORDER BY id DESC), '[]') AS items
    FROM paged
  `, [available, pageSize, (page - 1) * pageSize])
  return [200, { ...rows[0], page, pageSize }]
}

async function listClaims(pool, memberId) {
  const { rows } = await pool.query(`
    SELECT c.id AS "couponId", c.name, cl.created_at AS "claimedAt"
    FROM claims cl JOIN coupons c ON c.id = cl.coupon_id
    WHERE cl.member_id = $1
    ORDER BY cl.created_at DESC, cl.coupon_id DESC
  `, [memberId])
  return [200, { items: rows }]
}

async function route(pool, request) {
  const { pathname, searchParams } = new URL(request.url, 'http://localhost')
  if (request.method === 'GET' && pathname === '/health') {
    await pool.query('SELECT 1')
    return [200, { status: 'ok' }]
  }
  if (request.method === 'GET' && pathname === '/claims') {
    return listClaims(pool, claimsInput(searchParams))
  }
  if (request.method === 'GET' && pathname === '/coupons') {
    return listCoupons(pool, listInput(searchParams))
  }
  if (request.method === 'POST' && pathname === '/coupons') {
    const { name, stock } = couponInput(await readJson(request))
    const { rows } = await pool.query(
      'INSERT INTO coupons (name, stock) VALUES ($1, $2) RETURNING id, name, stock, claimed', [name, stock])
    return [201, rows[0]]
  }
  const match = pathname.match(/^\/coupons\/(\d{1,9})(\/claims(?:\/cancel)?)?$/)
  if (match) {
    const id = Number(match[1])
    if (request.method === 'GET' && !match[2]) {
      const coupon = await findCoupon(pool, id)
      return coupon ? [200, coupon] : [404, { error: '优惠券不存在' }]
    }
    if (request.method === 'POST' && match[2] === '/claims/cancel') {
      return cancelClaim(pool, id, memberInput((await readJson(request)) ?? {}))
    }
    if (request.method === 'POST' && match[2] === '/claims') return claim(pool, id, memberInput(await readJson(request)))
  }
  return [404, { error: '接口不存在' }]
}

export function createApp(pool) {
  // pg 将空闲连接的错误转发给池，借出期间则由连接自身发出。
  const logConnectionError = error => console.error('数据库连接错误', error.code, error.message)
  pool.on('error', logConnectionError)
  pool.on('acquire', client => client.on('error', logConnectionError))
  pool.on('release', (_, client) => client.off('error', logConnectionError))

  return createServer(async (request, response) => {
    let status, body
    try {
      ;[status, body] = await route(pool, request)
    } catch (error) {
      ;[status, body] = error instanceof InputError ? [400, { error: error.message }] : [500, { error: '服务器错误' }]
      if (status === 500) console.error(error)
    }
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    response.end(JSON.stringify(body))
  })
}
