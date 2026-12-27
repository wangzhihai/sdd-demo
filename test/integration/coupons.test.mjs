import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startApp } from '../helper.mjs'

let app
before(async () => { app = await startApp() })
after(() => app.stop())

const create = async (stock) => (await app.call('POST', '/coupons', { name: '测试券', stock })).body.id

test('创建并查询优惠券', async () => {
  const id = await create(3)
  const { status, body } = await app.call('GET', `/coupons/${id}`)
  assert.equal(status, 200)
  assert.deepEqual(body, { id, name: '测试券', stock: 3, claimed: 0 })
})

test('同一会员重复领取时失败，且不多扣库存', async () => {
  const id = await create(5)
  assert.equal((await app.call('POST', `/coupons/${id}/claims`, { memberId: 'm1' })).status, 201)
  assert.equal((await app.call('POST', `/coupons/${id}/claims`, { memberId: 'm1' })).status, 409)
  assert.equal((await app.call('GET', `/coupons/${id}`)).body.claimed, 1)
})

test('并发领取时不超发', async () => {
  const id = await create(3)
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => app.call('POST', `/coupons/${id}/claims`, { memberId: `c${i}` })))
  assert.equal(results.filter(({ status }) => status === 201).length, 3)
  const { rows } = await app.pool.query('SELECT count(*)::int AS n FROM claims WHERE coupon_id = $1', [id])
  assert.equal(rows[0].n, 3)
})

test('参数错误返回 400，不存在返回 404', async () => {
  assert.equal((await app.call('POST', '/coupons', { name: '', stock: 1 })).status, 400)
  assert.equal((await app.call('POST', '/coupons/999999999/claims', { memberId: 'm1' })).status, 404)
})
