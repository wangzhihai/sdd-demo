import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, test } from 'node:test'
import { startApp } from '../helper.mjs'

// 隔离其他并行测试的写入，所有连接共享当前用例的测试数据。
let schema, app
beforeEach(async () => {
  schema = 'list_' + randomUUID().replaceAll('-', '')
  app = await startApp({ options: '-c search_path=' + schema })
  await app.pool.query(`
    CREATE SCHEMA ${schema};
    CREATE TABLE coupons (LIKE public.coupons INCLUDING ALL);
    CREATE TABLE claims (LIKE public.claims INCLUDING ALL)
  `)
})
afterEach(async () => {
  try {
    await app.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
  } finally {
    await app.stop()
  }
})

async function list(query = '') {
  const { status, body } = await app.call('GET', '/coupons' + query)
  assert.equal(status, 200)
  return body
}

async function create(stock) {
  const result = await app.call('POST', '/coupons', { name: '列表券', stock })
  assert.equal(result.status, 201)
  return result.body
}

test('默认按编号倒序，逐页无遗漏，越界保留总数', async () => {
  assert.deepEqual(await list(), { items: [], total: 0, page: 1, pageSize: 20 })
  const expected = []
  for (let i = 0; i < 21; i++) expected.unshift(await create(i))
  assert.deepEqual(await list(), { items: expected.slice(0, 20), total: 21, page: 1, pageSize: 20 })
  for (let page = 1; page <= 4; page++) {
    const result = await list(`?page=${page}&pageSize=8&available=false&sort=asc`)
    assert.deepEqual(result, { items: expected.slice((page - 1) * 8, page * 8), total: 21, page, pageSize: 8 })
  }
})

test('筛选后分页，领完后隐藏，取消领取后重新出现', async () => {
  const older = await create(2)
  const last = await create(1)
  await create(0)
  const first = () => list('?available=true&pageSize=1')
  const initial = await first()
  assert.equal(initial.total, 2)
  assert.deepEqual(initial.items, [last])
  const path = `/coupons/${last.id}/claims`
  const member = { memberId: 'm1' }
  assert.equal((await app.call('POST', path, member)).status, 201)
  assert.deepEqual(await first(), { ...initial, total: initial.total - 1, items: [older] })
  assert.equal((await app.call('POST', path + '/cancel', member)).status, 200)
  assert.deepEqual(await first(), initial)
})

test('合法和非法查询均不改变优惠券或领取记录', async () => {
  const { id } = await create(1)
  assert.equal((await app.call('POST', `/coupons/${id}/claims`, { memberId: 'm' })).status, 201)
  const snapshot = async () => [
    (await app.pool.query('SELECT * FROM coupons ORDER BY id')).rows,
    (await app.pool.query('SELECT * FROM claims ORDER BY coupon_id, member_id')).rows
  ]
  const original = await snapshot()
  for (const key of ['page', 'pageSize', 'available']) {
    await list()
    const { status, body } = await app.call('GET', '/coupons?' + key + '=')
    assert.equal(status, 400)
    assert.deepEqual(Object.keys(body), ['error'])
    assert.match(body.error, new RegExp(key))
  }
  assert.deepEqual(await snapshot(), original)
})

test('并发创建、领取时列表长度与总数一致', async () => {
  const write = async () => {
    for (let i = 0; i < 10; i++) {
      const { id } = await create(1)
      assert.equal((await app.call('POST', `/coupons/${id}/claims`, { memberId: 'm' })).status, 201)
    }
  }
  const read = async available => {
    for (let i = 0; i < 12; i++) {
      const { items, total } = await list(`?pageSize=100&available=${available}`)
      assert.equal(items.length, total)
      if (available) assert.ok(items.every(item => item.claimed < item.stock))
    }
  }
  const results = await Promise.allSettled([write(), read(true), read(false)])
  for (const result of results) if (result.status === 'rejected') throw result.reason
})

test('拒绝重复、越界、非十进制整数和错误布尔值', async () => {
  for (const query of ['page=1&page=1', 'pageSize=2&pageSize=3', 'available=true&available=false',
    'page=1000001', 'pageSize=101', 'available=True', 'available=1',
    ...['0', '-1', '01', '%2B1', '1.0', '1e1', '1%20', '0x10'].flatMap(value =>
      [`page=${value}`, `pageSize=${value}`])]) {
    const result = await app.call('GET', '/coupons?' + query)
    assert.equal(result.status, 400, query)
    assert.match(result.body.error, new RegExp(query.split('=')[0]))
  }
  assert.deepEqual(await list('?page=1000000&pageSize=100&x=1&x=2'),
    { items: [], total: 0, page: 1000000, pageSize: 100 })
})
