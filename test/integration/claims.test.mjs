import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, test } from 'node:test'
import { startApp } from '../helper.mjs'

let schema, app
beforeEach(async () => {
  schema = 'claims_' + randomUUID().replaceAll('-', '')
  app = await startApp({ options: '-c search_path=' + schema + ' -c statement_timeout=5000' })
  await app.pool.query(`
    CREATE SCHEMA ${schema};
    CREATE TABLE coupons (LIKE public.coupons INCLUDING ALL);
    CREATE TABLE claims (LIKE public.claims INCLUDING ALL);
    INSERT INTO coupons (id, name, stock) VALUES (1, 'A', 2), (2, 'B', 1), (3, 'C', 1), (4, 'D', 1)
  `)
})
afterEach(async () => {
  try {
    await app.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  } finally {
    await app.stop()
  }
})

async function list(memberId = 'm1') {
  const { status, body } = await app.call('GET', '/claims?' + new URLSearchParams({ memberId }) + '&x=1&x=2')
  assert.equal(status, 200)
  assert.deepEqual(Object.keys(body), ['items'])
  return body.items
}

test('按完整领取时间倒序，同刻按编号倒序，仅返回指定会员的券', async () => {
  await app.pool.query(`
    INSERT INTO claims VALUES
      (1, 'm1', '2026-01-01 08:00:00.123456+08'),
      (2, 'm1', '2026-01-01 00:00:00.123123+00'),
      (3, 'm1', '2026-01-01 00:00:00.123123+00'),
      (1, 'm2', now()), (4, 'm2', now())
  `)
  const claimedAt = '2026-01-01T00:00:00.123Z'
  assert.deepEqual(await list(), [
    { couponId: 1, name: 'A', claimedAt },
    { couponId: 3, name: 'C', claimedAt },
    { couponId: 2, name: 'B', claimedAt }
  ])
})

test('编码后的会员号去掉首尾空白后区分大小写精确匹配', async () => {
  const ids = ['..', '李 A/..%&+', '李 a/..%&+', '李 AX..X&+']
  for (const [i, memberId] of ids.entries()) {
    assert.equal((await app.call('POST', `/coupons/${i + 1}/claims`, { memberId })).status, 201)
  }
  for (const [i, id] of ids.entries()) {
    assert.deepEqual((await list(' ' + id + ' ')).map(item => item.couponId), [i + 1])
  }
})

test('重复领取和已领完不增加记录，取消后再领返回新时间', async () => {
  const post = (id, suffix = '', memberId = 'm1') =>
    app.call('POST', `/coupons/${id}/claims` + suffix, { memberId })
  assert.deepEqual(await list(), [])
  assert.equal((await post(1)).status, 201)
  assert.equal((await post(1)).status, 409)
  assert.equal((await post(2)).status, 201)
  assert.equal((await post(2, '', 'm2')).status, 409)
  assert.deepEqual(await list('m2'), [])
  await app.pool.query("UPDATE claims SET created_at = '2000-01-01T00:00:00Z'")
  assert.equal((await post(1, '/cancel')).status, 200)
  const b = { couponId: 2, name: 'B', claimedAt: '2000-01-01T00:00:00.000Z' }
  assert.deepEqual(await list(), [b])
  assert.equal((await post(1)).status, 201)
  const { rows } = await app.pool.query('SELECT created_at FROM claims WHERE coupon_id = 1')
  assert.deepEqual(await list(), [{ couponId: 1, name: 'A', claimedAt: rows[0].created_at.toISOString() }, b])
  assert.equal((await post(1, '/cancel')).status, 200)
  assert.equal((await post(2, '/cancel')).status, 200)
  assert.deepEqual(await list(), [])
})

test('合法和非法查询均不改变数据，非法查询仅返回会员号错误', async () => {
  assert.equal((await app.call('POST', '/coupons/1/claims', { memberId: 'm1' })).status, 201)
  const snapshot = async () => [
    (await app.pool.query('SELECT * FROM coupons ORDER BY id')).rows,
    (await app.pool.query('SELECT *, created_at::text AS precise FROM claims')).rows
  ]
  const before = await snapshot()
  for (const query of ['', 'memberId=', 'memberId=+%09', 'memberId=m1&memberId=m1', 'memberId=m1%00']) {
    const { status, body } = await app.call('GET', '/claims?' + query)
    assert.equal(status, 400, query)
    assert.deepEqual(Object.keys(body), ['error'])
    assert.match(body.error, /memberId/)
    assert.equal((await list()).length, 1)
  }
  assert.deepEqual(await snapshot(), before)
})

test('并发领取与取消仅在提交后影响查询', async () => {
  const client = await app.pool.connect()
  try {
    await client.query('BEGIN')
    await client.query("INSERT INTO claims (coupon_id, member_id) VALUES (1, 'm1')")
    assert.deepEqual(await list(), [])
    await client.query('COMMIT')
    const committed = await list()
    assert.deepEqual(committed.map(item => item.couponId), [1])
    await client.query('BEGIN')
    await client.query('DELETE FROM claims WHERE coupon_id = 1')
    assert.deepEqual(await list(), committed)
    await client.query('COMMIT')
    assert.deepEqual(await list(), [])
  } finally {
    client.release(true)
  }
})
