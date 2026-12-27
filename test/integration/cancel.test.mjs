import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { startApp } from '../helper.mjs'

let app
before(async () => { app = await startApp({ connectionTimeoutMillis: 3000 }) })
after(() => app.stop())

const claim = (id, memberId) => app.call('POST', `/coupons/${id}/claims`, { memberId })
const cancel = (id, memberId) => app.call('POST', `/coupons/${id}/claims/cancel`, { memberId })
const unclaimed = { status: 404, body: { error: '未领取' } }

async function fullCoupon(...members) {
  const { body: { id } } = await app.call('POST', '/coupons', { name: '取消测试', stock: members.length })
  for (const member of members) assert.equal((await claim(id, member)).status, 201)
  return id
}

async function membersOf(id) {
  const { rows: [{ stock, claimed }] } = await app.pool.query('SELECT stock, claimed FROM coupons WHERE id = $1', [id])
  const { rows } = await app.pool.query('SELECT member_id FROM claims WHERE coupon_id = $1 ORDER BY member_id', [id])
  assert.equal(claimed, rows.length)
  assert.ok(claimed >= 0 && claimed <= stock)
  return rows.map(row => row.member_id)
}

test('AC-01 只删除指定会员的领取并退回一个名额', async () => {
  const id = await fullCoupon('m1', 'm2')
  const other = await fullCoupon('m1')
  assert.deepEqual(await cancel(id, ' m1 '), { status: 200, body: { couponId: id, memberId: 'm1' } })
  assert.deepEqual(await membersOf(id), ['m2'])
  assert.deepEqual(await membersOf(other), ['m1'])
})

test('AC-02 其他会员可领取退回的名额', async () => {
  const id = await fullCoupon('m1')
  assert.deepEqual(await claim(id, 'm2'), { status: 409, body: { error: '已领完' } })
  assert.equal((await cancel(id, 'm1')).status, 200)
  assert.equal((await claim(id, 'm2')).status, 201)
  assert.deepEqual(await membersOf(id), ['m2'])
})

test('AC-03 本人取消后可再次领取', async () => {
  const id = await fullCoupon('m1')
  assert.equal((await cancel(id, 'm1')).status, 200)
  assert.deepEqual(await membersOf(id), [])
  assert.equal((await claim(id, 'm1')).status, 201)
  assert.deepEqual(await membersOf(id), ['m1'])
})

test('AC-04 未领取或重复取消均不退名额', async () => {
  const id = await fullCoupon('m1', 'm2')
  assert.deepEqual(await cancel(id, 'm3'), unclaimed)
  assert.deepEqual(await membersOf(id), ['m1', 'm2'])
  assert.equal((await cancel(id, 'm1')).status, 200)
  assert.deepEqual(await cancel(id, 'm1'), unclaimed)
  assert.deepEqual(await membersOf(id), ['m2'])
})

test('AC-05 券不存在或请求体无效时拒绝取消', async () => {
  const id = await fullCoupon('m1')
  assert.deepEqual(await cancel(999999999, 'm1'), { status: 404, body: { error: '优惠券不存在' } })
  for (const body of ['{', '{}', 'null', '{"memberId":"  "}', '{"memberId":1}']) {
    const response = await fetch(`${app.base}/coupons/${id}/claims/cancel`, { method: 'POST', body })
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: body === '{' ? '请求体不是合法的 JSON' : 'memberId 不能为空' })
  }
  assert.deepEqual(await membersOf(id), ['m1'])
})

test('INV-01 并发取消只有一次成功', async () => {
  const id = await fullCoupon('m1', 'm2')
  const results = await Promise.all(Array.from({ length: 12 }, () => cancel(id, 'm1')))
  assert.equal(results.filter(r => r.status === 200).length, 1)
  for (const result of results) if (result.status !== 200) assert.deepEqual(result, unclaimed)
  assert.deepEqual(await membersOf(id), ['m2'])
})

async function waitForWaiter(blockerPid) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const { rows } = await app.pool.query(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`, [blockerPid])
    if (rows.length) return rows[0].pid
    await delay(10)
  }
  assert.fail(`未观察到等待进程 ${blockerPid} 释放锁的请求`)
}

test('INV-02 本人重复领取先等券锁，取消随后排队，不发生死锁', async () => {
  const id = await fullCoupon('m1', 'm2')
  // 留一个名额，让重复领取进入 INSERT，触发与取消的锁竞争。
  assert.equal((await cancel(id, 'm2')).status, 200)
  const holder = await app.pool.connect()
  let claiming, cancelling
  try {
    await holder.query('BEGIN')
    await holder.query('SELECT id FROM coupons WHERE id = $1 FOR UPDATE', [id])
    claiming = claim(id, 'm1')
    const claimant = await waitForWaiter(holder.processID)
    cancelling = cancel(id, 'm1')
    await waitForWaiter(claimant)
  } finally {
    await holder.query('ROLLBACK')
    holder.release()
  }
  const [claimed, cancelled] = await Promise.all([claiming, cancelling])
  assert.deepEqual(claimed, { status: 409, body: { error: '已领取过' } })
  assert.equal(cancelled.status, 200)
  assert.deepEqual(await membersOf(id), [])
})

test('INV-02 取消与本人及其他会员并发领取不超发、不死锁', async () => {
  const id = await fullCoupon('m1', 'm2')
  const applicants = ['m1', 'm2', ...Array.from({ length: 15 }, (_, i) => `other${i}`)]
  const [first, second, ...results] = await Promise.all([
    cancel(id, 'm1'), cancel(id, 'm2'), ...applicants.map(member => claim(id, member))
  ])
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  for (const result of results) assert.ok([201, 409].includes(result.status))
  const winners = applicants.filter((_, i) => results[i].status === 201)
  assert.deepEqual((await membersOf(id)).sort(), winners.sort())
})

test('空闲数据库连接被断开后服务仍可用', { timeout: 5000 }, async () => {
  const controller = await app.pool.connect()
  try {
    const idle = await app.pool.connect()
    idle.release()
    const removed = new Promise(resolve => app.pool.once('remove', resolve))
    await controller.query('SELECT pg_terminate_backend($1)', [idle.processID])
    assert.equal(await removed, idle)
    assert.equal((await app.call('GET', '/health')).status, 200)
  } finally {
    controller.release()
  }
})

test('INV-03 退回名额时数据库报错会回滚删除，解除故障后可重试', async () => {
  const id = await fullCoupon('m1')
  // 仅阻止本测试券的计数归零，其他券的更新不受影响。
  const constraint = `fail_cancel_${id}`
  await app.pool.query(`ALTER TABLE coupons ADD CONSTRAINT ${constraint} CHECK (id <> ${id} OR claimed > 0) NOT VALID`)
  try {
    assert.equal((await cancel(id, 'm1')).status, 500)
    assert.deepEqual(await membersOf(id), ['m1'])
  } finally {
    await app.pool.query(`ALTER TABLE coupons DROP CONSTRAINT ${constraint}`)
  }
  assert.equal((await cancel(id, 'm1')).status, 200)
  assert.deepEqual(await membersOf(id), [])
})
