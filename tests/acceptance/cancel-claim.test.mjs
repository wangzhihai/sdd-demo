// REQ-002 会员取消领取：端到端验收，使用真实服务进程与真实 PostgreSQL。
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startServer, waitForBlocked } from './support.mjs'

let app
before(async () => { app = await startServer() })
after(() => app.stop())

const UNCLAIMED = { status: 404, body: { error: '未领取' } }
const SERVER_ERROR = { status: 500, body: { error: '服务器错误' } }
const disconnected = (error) => ({ status: `连接断开：${error.cause?.code ?? error.message}` })
const ok = (couponId, memberId) => ({ status: 200, body: { couponId, memberId } })

test('AC-01 取消成功：只删除本人在该券的记录，名额恰好退回一个', async () => {
  const id = await app.coupon(3, ['m1', 'm2'])
  const other = await app.coupon(1, ['m1'])
  assert.deepEqual(await app.cancel(id, 'm1'), ok(id, 'm1'))
  assert.deepEqual(await app.membersOf(id), ['m2'])
  assert.deepEqual(await app.membersOf(other), ['m1'])
  assert.equal((await app.call('GET', `/coupons/${id}`)).body.claimed, 1)
})

test('AC-01 memberId 与领取一致：去掉两端空格，特殊字符原样匹配', async () => {
  const members = ['a/../b', "x' OR '1'='1", '会员 一', 'M1', 'm1']
  const id = await app.coupon(members.length, members)
  const left = [...members]
  for (const member of members) {
    assert.deepEqual(await app.cancel(id, `  ${member}\t`), ok(id, member))
    left.shift()
    assert.deepEqual(await app.membersOf(id), [...left].sort())
  }
})

test('AC-02 名额退回后其他人可以领取', async () => {
  const id = await app.coupon(1, ['m1'])
  assert.deepEqual(await app.claim(id, 'm2'), { status: 409, body: { error: '已领完' } })
  assert.deepEqual(await app.cancel(id, 'm1'), ok(id, 'm1'))
  assert.deepEqual(await app.claim(id, 'm2'), { status: 201, body: { couponId: id, memberId: 'm2' } })
  assert.deepEqual(await app.membersOf(id), ['m2'])
})

test('AC-03 取消后本人可以再次领取；名额已被他人领走时返回已领完', async () => {
  const id = await app.coupon(1, ['m1'])
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(await app.cancel(id, 'm1'), ok(id, 'm1'))
    assert.equal((await app.claim(id, 'm1')).status, 201)
    assert.deepEqual(await app.membersOf(id), ['m1'])
  }
  assert.deepEqual(await app.claim(id, 'm1'), { status: 409, body: { error: '已领完' } })
  await app.cancel(id, 'm1')
  await app.claim(id, 'm2')
  assert.deepEqual(await app.claim(id, 'm1'), { status: 409, body: { error: '已领完' } })
  assert.deepEqual(await app.membersOf(id), ['m2'])
})

test('AC-04 未领取或已取消：返回 404，数据不变', async () => {
  const id = await app.coupon(3, ['m1', 'm2'])
  const empty = await app.coupon(0)
  assert.deepEqual(await app.cancel(id, 'm3'), UNCLAIMED)
  assert.deepEqual(await app.cancel(id, 'M1'), UNCLAIMED)
  assert.deepEqual(await app.cancel(empty, 'm1'), UNCLAIMED)
  assert.deepEqual(await app.membersOf(empty), [])
  assert.deepEqual(await app.membersOf(id), ['m1', 'm2'])
  assert.deepEqual(await app.cancel(id, 'm1'), ok(id, 'm1'))
  assert.deepEqual(await app.cancel(id, 'm1'), UNCLAIMED)
  assert.deepEqual(await app.membersOf(id), ['m2'])
})

test('AC-05 优惠券不存在返回 404', async () => {
  for (const id of [0, 999999999]) {
    assert.deepEqual(await app.cancel(id, 'm1'), { status: 404, body: { error: '优惠券不存在' } })
  }
})

test('AC-05 请求体不合法返回 400，数据不变', async () => {
  const id = await app.coupon(1, ['m1'])
  const path = `/coupons/${id}/claims/cancel`
  for (const body of ['{', 'm1', '{"memberId":"m1"']) {
    assert.deepEqual(await app.raw('POST', path, body), { status: 400, body: { error: '请求体不是合法的 JSON' } }, body)
  }
  for (const body of [undefined, '', '{}', 'null', '[]', '"m1"', '1', '{"memberId":null}', '{"memberId":""}',
    '{"memberId":" \\t\\n"}', '{"memberId":1}', '{"memberId":true}', '{"memberId":["m1"]}', '{"memberId":{}}']) {
    assert.deepEqual(await app.raw('POST', path, body), { status: 400, body: { error: 'memberId 不能为空' } }, String(body))
  }
  assert.deepEqual(await app.membersOf(id), ['m1'])
})

test('INV-01 同一会员并发取消：恰好一次成功，只退一个名额', async () => {
  for (let round = 0; round < 10; round++) {
    const id = await app.coupon(4, ['m1', 'm2', 'm3'])
    const results = await Promise.all(Array.from({ length: 25 }, () => app.cancel(id, 'm1')))
    assert.equal(results.filter((result) => result.status === 200).length, 1)
    for (const result of results) if (result.status !== 200) assert.deepEqual(result, UNCLAIMED)
    assert.deepEqual(await app.membersOf(id), ['m2', 'm3'])
  }
})

test('INV-01 不同会员并发取消：各退一个名额，不丢失更新', async () => {
  const members = Array.from({ length: 20 }, (_, i) => `m${i}`)
  const id = await app.coupon(21, [...members, 'keep'])
  const results = await Promise.all(members.map((member) => app.cancel(id, member)))
  assert.deepEqual(results, members.map((member) => ok(id, member)))
  assert.deepEqual(await app.membersOf(id), ['keep'])
})

// 固定交错：外部事务先锁住券，让本人的领取、取消依次排队，再同时放行。
// 取消若没有先锁券，就会先删掉领取记录再等券，而领取持有券并等待该记录，形成死锁。
test('INV-02 同一会员的领取与取消交错：不因死锁返回 500', async () => {
  const id = await app.coupon(2, ['m1', 'm2'])
  assert.deepEqual(await app.cancel(id, 'm2'), ok(id, 'm2'))
  const holder = await app.db.connect()
  let claiming, cancelling
  try {
    await holder.query('BEGIN')
    await holder.query('SELECT 1 FROM coupons WHERE id = $1 FOR UPDATE', [id])
    claiming = app.claim(id, 'm1')
    await waitForBlocked(app.db, 1)
    cancelling = app.cancel(id, 'm1')
    await waitForBlocked(app.db, 2)
  } finally {
    await holder.query('COMMIT')
    holder.release()
  }
  const [claimed, cancelled] = await Promise.all([claiming, cancelling])
  const members = await app.membersOf(id)
  assert.deepEqual({ claimed, cancelled, members }, {
    claimed: { status: 409, body: { error: '已领取过' } }, cancelled: ok(id, 'm1'), members: []
  })
})

// 留一个名额，否则领取不等锁就返回已领完，无法排在取消之后。
test('INV-02 取消先排队、本人与他人的领取随后：退回的名额恰好再被领走一次', async () => {
  const id = await app.coupon(2, ['m1'])
  const applicants = ['m1', 'm3', 'm4']
  const holder = await app.db.connect()
  const pending = []
  try {
    await holder.query('BEGIN')
    await holder.query('SELECT 1 FROM coupons WHERE id = $1 FOR UPDATE', [id])
    for (const send of [() => app.cancel(id, 'm1'), ...applicants.map((member) => () => app.claim(id, member))]) {
      pending.push(send())
      await waitForBlocked(app.db, pending.length)
    }
  } finally {
    await holder.query('COMMIT')
    holder.release()
  }
  const [cancelled, ...claims] = await Promise.all(pending)
  assert.deepEqual(cancelled, ok(id, 'm1'))
  assert.deepEqual(claims.map((result) => result.status).sort(), [201, 201, 409])
  assert.deepEqual(claims.find((result) => result.status === 409).body, { error: '已领完' })
  assert.deepEqual(await app.membersOf(id), applicants.filter((_, i) => claims[i].status === 201))
})

test('INV-02 两个服务实例上反复取消与领取：成功次数与落库一致，无 500', async (t) => {
  const second = await startServer('req002-second')
  t.after(() => second.stop())
  const members = Array.from({ length: 6 }, (_, i) => `m${i}`)
  const id = await app.coupon(3, members.slice(0, 3))
  const balance = new Map(members.map((member, i) => [member, i < 3 ? 1 : 0]))
  const unexpected = []
  // 每个会员在两个实例上各有一个取消循环与一个领取循环。
  await Promise.all(members.flatMap((member) => [app, second].flatMap((server) => [
    ['cancel', 200, [404], -1], ['claim', 201, [409], 1]
  ].map(async ([action, success, rejected, change]) => {
    for (let i = 0; i < 25; i++) {
      const result = await server[action](id, member)
      if (result.status === success) balance.set(member, balance.get(member) + change)
      else if (!rejected.includes(result.status)) unexpected.push({ action, member, ...result })
    }
  }))))
  assert.deepEqual(unexpected, [])
  assert.deepEqual(await app.membersOf(id), members.filter((member) => balance.get(member) === 1))
  assert.ok([...balance.values()].every((count) => count === 0 || count === 1), JSON.stringify([...balance]))
})

test('INV-02 领完的券上取消与领取大量并发：不超发、无 500', async () => {
  const holders = Array.from({ length: 6 }, (_, i) => `h${i}`)
  const others = Array.from({ length: 6 }, (_, i) => `o${i}`)
  const failures = []
  for (let round = 0; round < 30; round++) {
    const id = await app.coupon(holders.length, holders)
    const [cancels, claims] = await Promise.all([
      Promise.all(holders.map((member) => app.cancel(id, member))),
      Promise.all([...holders, ...others].map((member) => app.claim(id, member)))
    ])
    for (const result of cancels) if (result.status !== 200) failures.push({ round, type: 'cancel', ...result })
    for (const result of claims) if (![201, 409].includes(result.status)) failures.push({ round, type: 'claim', ...result })
    const succeeded = (results) => results.filter((result) => [200, 201].includes(result.status)).length
    const members = await app.membersOf(id)
    assert.equal(members.length, holders.length - succeeded(cancels) + succeeded(claims))
  }
  assert.deepEqual(failures, [])
})

// 在指定券上注入故障，结束时清除。when 决定故障发生在退回名额时还是提交时。
async function withFault(id, when, action) {
  const name = `req002_fault_${id}`
  await app.db.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '注入故障'; END $$`)
  try {
    await app.db.query(when === 'commit'
      ? `CREATE CONSTRAINT TRIGGER ${name} AFTER UPDATE ON coupons DEFERRABLE INITIALLY DEFERRED
           FOR EACH ROW WHEN (NEW.id = ${id}) EXECUTE FUNCTION ${name}()`
      : `CREATE TRIGGER ${name} BEFORE UPDATE ON coupons FOR EACH ROW WHEN (NEW.id = ${id}) EXECUTE FUNCTION ${name}()`)
    await action()
  } finally {
    await app.db.query(`DROP FUNCTION ${name}() CASCADE`)
  }
}

for (const [when, label] of [['update', '退回名额时'], ['commit', '提交时']]) {
  test(`INV-03 ${label}失败：返回 500 并整体回滚，恢复后可以取消`, async () => {
    const id = await app.coupon(2, ['m1', 'm2'])
    await withFault(id, when, async () => {
      // 多于连接池大小，确认失败后连接被归还且不残留事务。
      for (let i = 0; i < 12; i++) {
        assert.deepEqual(await app.cancel(id, 'm1'), SERVER_ERROR)
      }
      assert.deepEqual(await app.membersOf(id), ['m1', 'm2'])
    })
    assert.deepEqual(await app.cancel(id, 'm1'), ok(id, 'm1'))
    assert.deepEqual(await app.membersOf(id), ['m2'])
  })
}

// 连接中断是“数据库操作失败”的一种。使用单独的服务进程，避免进程退出时影响其他用例。
for (const [stage, trigger] of [
  ['UPDATE', 'TRIGGER $ BEFORE UPDATE ON coupons'],
  ['COMMIT', 'CONSTRAINT TRIGGER $ AFTER UPDATE ON coupons DEFERRABLE INITIALLY DEFERRED']
]) {
  test(`INV-03 停在 ${stage} 时连接中断：返回 500 并整体回滚，服务仍可用`, async (t) => {
    const own = await startServer('req002-own')
    t.after(() => own.stop())
    const id = await own.coupon(2, ['m1', 'm2'])
    const name = `req002_pause_${id}`
    const holder = await own.db.connect()
    let result
    try {
      // 让该语句停在触发器中，此时领取记录已删除、事务未提交。
      await holder.query('SELECT pg_advisory_lock(2002, $1)', [id])
      await holder.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(2002, ${id}); RETURN NEW; END $$`)
      await holder.query(`CREATE ${trigger.replace('$', name)} FOR EACH ROW WHEN (NEW.id = ${id}) EXECUTE FUNCTION ${name}()`)
      const cancelling = own.cancel(id, 'm1').catch(disconnected)
      const [blocked] = await waitForBlocked(own.db, 1)
      assert.ok(blocked.query.startsWith(stage), blocked.query)
      await holder.query('SELECT pg_terminate_backend($1)', [blocked.pid])
      result = await cancelling
    } finally {
      await holder.query('SELECT pg_advisory_unlock(2002, $1)', [id])
      await holder.query(`DROP FUNCTION IF EXISTS ${name}() CASCADE`)
      holder.release()
    }
    assert.deepEqual(await own.membersOf(id), ['m1', 'm2'])
    assert.deepEqual(result, SERVER_ERROR)
    assert.deepEqual(await own.cancel(id, 'm1'), ok(id, 'm1'))
    assert.deepEqual(await own.membersOf(id), ['m2'])
  })
}

test('INV-03 连接池中的连接全部中断：在途取消返回 500，排队的取消用新连接完成', async (t) => {
  const own = await startServer('req002-own')
  t.after(() => own.stop())
  // pg 连接池默认 10 个连接：前 10 个取消占满连接池并等待券锁，后 5 个在池中排队。
  const members = Array.from({ length: 15 }, (_, i) => `m${String(i).padStart(2, '0')}`)
  const [active, queued] = [members.slice(0, 10), members.slice(10)]
  const id = await own.coupon(members.length, members)
  const holder = await own.db.connect()
  const cancelAll = (list) => Promise.all(list.map((member) => own.cancel(id, member).catch(disconnected)))
  let first, rest
  try {
    await holder.query('BEGIN')
    await holder.query('SELECT 1 FROM coupons WHERE id = $1 FOR UPDATE', [id])
    first = cancelAll(active)
    const blocked = await waitForBlocked(own.db, active.length)
    rest = cancelAll(queued)
    await holder.query('SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid', [blocked.map(({ pid }) => pid)])
    assert.deepEqual(await first, active.map(() => SERVER_ERROR))
    await waitForBlocked(own.db, queued.length)
  } finally {
    await holder.query('COMMIT')
    holder.release()
  }
  assert.deepEqual(await rest, queued.map((member) => ok(id, member)))
  assert.deepEqual(await own.membersOf(id), active)
  assert.deepEqual(await cancelAll(active), active.map((member) => ok(id, member)))
  assert.deepEqual(await own.membersOf(id), [])
})

test('INV-03 空闲连接全部中断：服务进程不退出，之后可以取消', async (t) => {
  const own = await startServer('req002-idle')
  t.after(() => own.stop())
  const id = await own.coupon(1, ['m1'])
  await Promise.all(Array.from({ length: 10 }, () => own.call('GET', '/health')))
  const { rowCount } = await own.db.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = 'req002-idle'`)
  assert.ok(rowCount > 0)
  // 服务收到断开通知之前的请求允许失败，但必须很快恢复。
  const deadline = Date.now() + 5_000
  while ((await own.call('GET', '/health').catch(disconnected)).status !== 200) {
    assert.equal(own.child.exitCode, null, '服务进程已退出')
    assert.ok(Date.now() < deadline, '服务未恢复')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.deepEqual(await own.cancel(id, 'm1'), ok(id, 'm1'))
  assert.deepEqual(await own.membersOf(id), [])
})

test('回归：领取接口不受路由改动影响，取消路径不接受其他方法', async () => {
  const id = await app.coupon(1, ['m1'])
  const missing = { status: 404, body: { error: '接口不存在' } }
  for (const method of ['GET', 'DELETE', 'PUT']) {
    assert.deepEqual(await app.call(method, `/coupons/${id}/claims/cancel`), missing)
  }
  for (const path of [`/coupons/${id}/cancel`, `/coupons/${id}/claims/cancel/`, `/coupons/${id}/claims/cancelx`]) {
    assert.deepEqual(await app.call('POST', path, { memberId: 'm1' }), missing)
  }
  // 超过连接池大小的并发领取，确认已领完的查询不会耗尽连接。
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => app.claim(id, `x${i}`)))
  for (const result of results) assert.deepEqual(result, { status: 409, body: { error: '已领完' } })
  assert.deepEqual(await app.membersOf(id), ['m1'])
})
