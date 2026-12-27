// REQ-004 查询会员已领取的优惠券：端到端验收，使用真实服务进程与真实 PostgreSQL。
// 使用独立数据库，编号可从 1 重新开始，也能断言两张表的全部内容。
import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { createDatabase, startServer, waitForBlocked } from './support.mjs'

let database, app
before(async () => {
  database = await createDatabase('req004')
  app = await startServer('req004-server', database.url)
})
after(async () => {
  await app?.stop()
  await database?.drop()
})
beforeEach(() => app.db.query('TRUNCATE coupons, claims RESTART IDENTITY'))

const SERVER_ERROR = { status: 500, body: { error: '服务器错误' } }
const ids = (items) => items.map((item) => item.couponId)
const pathOf = (memberId) => `/claims?memberId=${encodeURIComponent(memberId)}`
const withOptions = (options) => {
  const url = new URL(database.url)
  url.searchParams.set('options', options)
  return url.href
}

// 查询，并核对任何成功响应都必须满足的约定。
async function list(memberId, server = app) {
  const { status, body } = await server.call('GET', pathOf(memberId))
  assert.equal(status, 200, `${memberId} ${JSON.stringify(body)}`)
  assert.deepEqual(Object.keys(body), ['items'])
  for (const item of body.items) {
    assert.deepEqual(Object.keys(item).sort(), ['claimedAt', 'couponId', 'name'])
    assert.ok(Number.isInteger(item.couponId), JSON.stringify(item))
    assert.match(item.claimedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  }
  assert.equal(new Set(ids(body.items)).size, body.items.length, `同一张券重复出现：${ids(body.items)}`)
  body.items.slice(1).forEach((item, i) => {
    assert.ok(body.items[i].claimedAt >= item.claimedAt, `未按领取时间从新到旧：${JSON.stringify(body.items)}`)
  })
  return body.items
}

// 直接读库得到该会员应有的结果。时间由数据库格式化，不经过驱动的日期换算。
async function stored(memberId) {
  const { rows } = await app.db.query(
    `SELECT coupon_id AS "couponId", (SELECT name FROM coupons WHERE id = coupon_id) AS name,
            to_char(date_trunc('milliseconds', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "claimedAt"
       FROM claims WHERE member_id = $1 ORDER BY created_at DESC, coupon_id DESC`, [memberId])
  return rows
}

async function create(stock = 5, name = '查询验收') {
  const { status, body } = await app.call('POST', '/coupons', { name, stock })
  assert.equal(status, 201)
  return body.id
}

async function succeed(action, id, memberId, server = app) {
  const result = await server[action](id, memberId)
  assert.equal(result.status, action === 'claim' ? 201 : 200, `${action} ${JSON.stringify(result)}`)
}

test('[REQ-004] AC-01 恰好返回本人领取的全部券，名称与领取时间正确', async () => {
  const names = ['引号 " \' \\ 与\n换行', '<b>&amp;</b>', '🎫 全角　空格', 'null', '同名', '同名']
  const coupons = []
  for (const name of names) coupons.push(await create(5, name))
  const unclaimed = await create(5, '无人领取')
  const onlyOther = await create(5, '只有他人领取')
  const mine = [coupons[3], coupons[0], coupons[5], coupons[1], coupons[4], coupons[2]]
  const windows = new Map()
  for (const id of mine) {
    const from = Date.now()
    await succeed('claim', id, 'm1')
    windows.set(id, [from, Date.now()])
    await succeed('claim', id, 'm2')
  }
  await succeed('claim', onlyOther, 'm2')

  const items = await list('m1')
  assert.deepEqual(ids(items), [...mine].reverse())
  assert.ok(!ids(items).includes(unclaimed) && !ids(items).includes(onlyOther))
  for (const item of items) {
    assert.equal(item.name, names[coupons.indexOf(item.couponId)])
    const [from, to] = windows.get(item.couponId)
    const at = Date.parse(item.claimedAt)
    assert.ok(at >= from && at <= to, `${item.claimedAt} 不在领取期间 ${from}..${to}`)
  }
  assert.deepEqual(items, await stored('m1'))
  assert.deepEqual(ids(await list('m2')), [onlyOther, ...[...mine].reverse()])
})

test('[REQ-004] AC-01 一次返回全部结果，没有数量上限，未约定的参数被忽略', async () => {
  await app.db.query(`INSERT INTO coupons (name, stock, claimed) SELECT 'c' || i, 1, 1 FROM generate_series(1, 1500) i`)
  await app.db.query(`INSERT INTO claims SELECT i, 'm1', timestamptz '2026-01-01 00:00Z' + i * interval '1 ms' FROM generate_series(1, 1500) i`)
  const items = await list('m1')
  assert.deepEqual(items, await stored('m1'))
  assert.equal(items.length, 1500)
  for (const extra of ['&page=2&pageSize=1', '&x=1&x=2', '&MemberId=m2&memberid=m3&memberId%5B%5D=m4', '&couponId=1&available=false']) {
    assert.deepEqual(await app.call('GET', pathOf('m1') + extra), { status: 200, body: { items } }, extra)
  }
})

test('[REQ-004] AC-01 领取时间始终是 UTC 毫秒，不受进程与数据库时区影响', async () => {
  for (let i = 0; i < 4; i++) await create()
  await app.db.query(`INSERT INTO claims VALUES
    (1, 'm1', '2026-01-01 05:30:00+05:30'), (2, 'm1', '2025-12-31 23:59:59.999999+00'),
    (3, 'm1', '2026-07-01 00:00:00.007+08'), (4, 'm1', '2024-02-29 12:00:00.1-03:30')`)
  const expected = [
    [3, '2026-06-30T16:00:00.007Z'], [1, '2026-01-01T00:00:00.000Z'],
    [2, '2025-12-31T23:59:59.999Z'], [4, '2024-02-29T15:30:00.100Z']]
  for (const zone of ['UTC', 'Asia/Kolkata', 'America/St_Johns']) {
    const original = process.env.TZ
    process.env.TZ = zone
    let server
    try {
      server = await startServer('req004-zone', withOptions(`-c TimeZone=${zone}`))
    } finally {
      if (original === undefined) delete process.env.TZ
      else process.env.TZ = original
    }
    try {
      assert.deepEqual((await list('m1', server)).map((item) => [item.couponId, item.claimedAt]), expected, zone)
    } finally {
      await server.stop()
    }
  }
})

test('[REQ-004] AC-01 回归：只新增 GET /claims，现有接口与其他路径不变', async () => {
  const missing = { status: 404, body: { error: '接口不存在' } }
  const id = await create(1, '回归')
  assert.deepEqual(await app.claim(id, ' m1 '), { status: 201, body: { couponId: id, memberId: 'm1' } })
  assert.deepEqual(await app.claim(id, 'm1'), { status: 409, body: { error: '已领完' } })
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    assert.deepEqual(await app.call(method, pathOf('m1')), missing, method)
  }
  for (const path of ['/claims/', '/claims/m1', '/Claims?memberId=m1', `/coupons/${id}/claims?memberId=m1`]) {
    assert.deepEqual(await app.call('GET', path), missing, path)
  }
  const coupon = { id, name: '回归', stock: 1, claimed: 1 }
  assert.deepEqual(await app.call('GET', `/coupons/${id}`), { status: 200, body: coupon })
  assert.deepEqual(await app.call('GET', '/coupons'), { status: 200, body: { items: [coupon], total: 1, page: 1, pageSize: 20 } })
  assert.deepEqual(await app.claim(id, ' '), { status: 400, body: { error: 'memberId 不能为空' } })
  assert.deepEqual(await app.cancel(id, 'm1'), { status: 200, body: { couponId: id, memberId: 'm1' } })
  assert.deepEqual(await app.cancel(id, 'm1'), { status: 404, body: { error: '未领取' } })
})

test('[REQ-004] AC-02 按完整精度从新到旧，时间相同时编号大的在前', async () => {
  for (let i = 0; i < 12; i++) await create()
  // 乱序写入；编号跨过 9 → 10，按文本排序会暴露；同一毫秒内仅微秒不同，按毫秒排序会暴露。
  await app.db.query(`INSERT INTO claims VALUES
    (9, 'm1', '2026-01-01 00:00:00.500100Z'), (2, 'm1', '2026-01-01 00:00:00.500100Z'),
    (11, 'm1', '2026-01-01 00:00:00.500100Z'), (10, 'm1', '2026-01-01 00:00:00.500100Z'),
    (1, 'm1', '2026-01-01 00:00:00.500900Z'), (12, 'm1', '2026-01-01 00:00:00.500001Z'),
    (3, 'm1', '2026-01-02 00:00:00Z'), (8, 'm1', '2025-12-31 00:00:00Z'),
    (4, 'm1', '2026-01-02 07:00:00+08'), (5, 'm2', '2026-01-03 00:00:00Z')`)
  const expected = [3, 4, 1, 11, 10, 9, 2, 12, 8]
  assert.deepEqual(ids(await list('m1')), expected)
  // 改写部分行，使物理存储顺序变化，结果不变。
  await app.db.query(`UPDATE claims SET created_at = created_at WHERE coupon_id IN (9, 3, 11)`)
  assert.deepEqual(ids(await list('m1')), expected)
})

test('[REQ-004] AC-03 从未领取或已全部取消：200 与空数组', async () => {
  const empty = { status: 200, body: { items: [] } }
  assert.deepEqual(await app.call('GET', pathOf('m1')), empty)
  const coupons = [await create(), await create()]
  for (const id of coupons) {
    await succeed('claim', id, 'm1')
    await succeed('claim', id, 'm2')
  }
  assert.deepEqual(await app.call('GET', pathOf('从未出现')), empty)
  for (const id of coupons) await succeed('cancel', id, 'm1')
  assert.deepEqual(await app.call('GET', pathOf('m1')), empty)
  assert.equal((await list('m2')).length, 2)
})

test('[REQ-004] AC-04 取消后只剩另一张；重新领取后恰好出现一次，时间为重新领取的时间', async () => {
  const [a, b] = [await create(1, 'A'), await create(1, 'B')]
  await succeed('claim', a, 'm1')
  await succeed('claim', b, 'm1')
  const [itemB, itemA] = await list('m1')
  assert.deepEqual([itemA.couponId, itemB.couponId], [a, b])
  let last = itemA.claimedAt
  for (let round = 0; round < 3; round++) {
    await succeed('cancel', a, 'm1')
    assert.deepEqual(await list('m1'), [itemB])
    await new Promise((resolve) => setTimeout(resolve, 5))
    const from = Date.now()
    await succeed('claim', a, 'm1')
    const items = await list('m1')
    assert.deepEqual(items, [{ couponId: a, name: 'A', claimedAt: items[0].claimedAt }, itemB])
    assert.ok(Date.parse(items[0].claimedAt) >= from && items[0].claimedAt > last, `${last} → ${items[0].claimedAt}`)
    assert.deepEqual(items, await stored('m1'))
    last = items[0].claimedAt
  }
})

test('[REQ-004] AC-05 特殊字符与相似会员号互不混淆，首尾空白不影响匹配', async () => {
  const members = ['m1', 'M1', 'm', 'm11', 'm%', 'm_', '%', '_', '%25', '%2F', '..', '.', '../m1', '/', 'a/b', 'a//b', 'a b', 'a  b',
    'a+b', 'a%20b', 'a&b', 'a&memberId=m1', 'a=b', 'a#b', 'a?b', 'a;b', "x' OR '1'='1", 'a\\b', '"m1"', 'a\nb',
    '李雷', '李 雷', '🎫', 'é', 'e\u0301', 'ß', 'ss', 'null', 'undefined', '0']
  const owner = new Map()
  for (const member of members) {
    const id = await create(1, member)
    await succeed('claim', id, member)
    owner.set(member, id)
  }
  for (const member of members) {
    for (const value of [member, `  ${member}\t`, `\n\u3000${member}\u00a0 `]) {
      assert.deepEqual(ids(await list(value)), [owner.get(member)], JSON.stringify(value))
    }
    // 另一种合法编码：空格写成 +，或把每个字节都编码。
    const every = [...Buffer.from(member)].map((byte) => '%' + byte.toString(16).padStart(2, '0')).join('')
    for (const query of [new URLSearchParams({ memberId: member }), `memberId=${every}`]) {
      const { status, body } = await app.call('GET', `/claims?${query}`)
      assert.deepEqual([status, ids(body.items)], [200, [owner.get(member)]], String(query))
    }
  }
  for (const similar of ['李', 'a', 'A b', 'É', 'm1 1', 'a\tb']) assert.deepEqual(await list(similar), [], similar)
})

const ILLEGAL = ['', '?', '?memberId', '?memberId=', '?memberId=%20', '?memberId=+%09%0A%0D', '?memberId=%E3%80%80%C2%A0',
  '?memberId=m1&memberId=m1', '?memberId=m1&memberId=', '?memberId=&memberId=m1', '?memberId=m1&x=1&member%49d=m2',
  '?memberId=%00', '?memberId=m1%00', '?memberId=%00m1', '?memberId=m%001', '?memberId=+%00+',
  '?memberid=m1', '?memberId%5B%5D=m1', '?member=m1']

test('[REQ-004] AC-06 参数不合法：400 且只返回指明 memberId 的错误', async () => {
  const id = await create()
  await succeed('claim', id, 'm1')
  for (const query of ILLEGAL) {
    const { status, body } = await app.call('GET', `/claims${query}`)
    assert.equal(status, 400, query)
    assert.deepEqual(Object.keys(body), ['error'], query)
    assert.match(body.error, /memberId/, query)
  }
  assert.deepEqual(ids(await list('m1')), [id])
})

// 让真实的领取或取消停在指定阶段：数据已改、事务未提交，期间执行 action，然后放行或中断该连接。
async function whilePaused(stage, start, action, { terminate = false } = {}) {
  const holder = await app.db.connect()
  let pending
  try {
    await holder.query('SELECT pg_advisory_lock(2004)')
    await holder.query(`CREATE FUNCTION req004_pause() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock_shared(2004); RETURN NULL; END $$`)
    await holder.query(stage === 'COMMIT'
      ? `CREATE CONSTRAINT TRIGGER req004_pause AFTER INSERT OR DELETE ON claims DEFERRABLE INITIALLY DEFERRED
           FOR EACH ROW EXECUTE FUNCTION req004_pause()`
      : `CREATE TRIGGER req004_pause AFTER ${stage} ON claims FOR EACH ROW EXECUTE FUNCTION req004_pause()`)
    pending = start()
    const [blocked] = await waitForBlocked(app.db, 1)
    assert.ok(blocked.query.startsWith(stage), blocked.query)
    await action()
    // 查询没有被阻塞，写入仍停在原处。
    assert.equal((await waitForBlocked(app.db, 1))[0].pid, blocked.pid)
    if (terminate) {
      await holder.query('SELECT pg_terminate_backend($1)', [blocked.pid])
      return await pending
    }
  } finally {
    await holder.query('SELECT pg_advisory_unlock_all()')
    await pending?.catch(() => {})
    await holder.query('DROP FUNCTION IF EXISTS req004_pause() CASCADE')
    holder.release()
  }
  return pending
}

for (const stage of ['INSERT', 'COMMIT']) {
  test(`[REQ-004] INV-01 领取停在 ${stage}：提交前查不到，提交后立即查到`, async () => {
    const [a, b] = [await create(1), await create(1)]
    await succeed('claim', a, 'm1')
    const before = await list('m1')
    const result = await whilePaused(stage, () => app.claim(b, 'm1'), async () => {
      for (let i = 0; i < 12; i++) assert.deepEqual(await list('m1'), before)
    })
    assert.equal(result.status, 201)
    assert.deepEqual(ids(await list('m1')), [b, a])
    assert.deepEqual(await app.membersOf(b), ['m1'])
  })
}

for (const stage of ['DELETE', 'COMMIT']) {
  test(`[REQ-004] INV-01 取消停在 ${stage}：提交前仍返回该券，提交后不再返回`, async () => {
    const [a, b] = [await create(1), await create(1)]
    await succeed('claim', a, 'm1')
    await succeed('claim', b, 'm1')
    const before = await list('m1')
    const result = await whilePaused(stage, () => app.cancel(b, 'm1'), async () => {
      for (let i = 0; i < 12; i++) assert.deepEqual(await list('m1'), before)
    })
    assert.equal(result.status, 200)
    assert.deepEqual(ids(await list('m1')), [a])
    assert.deepEqual(await app.membersOf(b), [])
  })
}

test('[REQ-004] INV-01 领取与取消在提交前中断：回滚后查询结果与原来相同', async () => {
  const [a, b] = [await create(1), await create(1)]
  await succeed('claim', a, 'm1')
  const before = await list('m1')
  const unchanged = async () => assert.deepEqual(await list('m1'), before)
  for (const start of [() => app.claim(b, 'm1'), () => app.cancel(a, 'm1')]) {
    const result = await whilePaused('COMMIT', start, unchanged, { terminate: true })
      .catch((error) => ({ status: `连接断开：${error.cause?.code ?? error.message}` }))
    await unchanged()
    assert.deepEqual([await app.membersOf(a), await app.membersOf(b)], [['m1'], []])
    assert.deepEqual(result, SERVER_ERROR)
  }
})

test('[REQ-004] INV-01 争抢最后一个名额：失败的会员在任何时刻都查不到该券', async () => {
  const members = Array.from({ length: 6 }, (_, i) => `m${i}`)
  let polls = 0
  for (let round = 0; round < 25; round++) {
    const id = await create(1)
    let racing = true
    const seen = new Set()
    const poll = async (member) => {
      do {
        const items = await list(member)
        polls++
        if (ids(items).includes(id)) seen.add(member)
      } while (racing)
    }
    const polling = Promise.all(members.map(poll))
    // 每人同时发出两次领取，使已领完与重复领取两种失败都可能发生。
    const results = await Promise.all(members.flatMap((member) => [app.claim(id, member), app.claim(id, member)]))
      .finally(() => { racing = false })
    await polling
    const winners = members.filter((_, i) => results[2 * i].status === 201 || results[2 * i + 1].status === 201)
    assert.deepEqual(results.map((result) => result.status).sort(), [201, ...Array(11).fill(409)])
    assert.deepEqual(await app.membersOf(id), winners)
    for (const member of seen) assert.ok(winners.includes(member), `${member} 领取失败却查到了券 ${id}`)
    for (const member of members) {
      assert.equal(ids(await list(member)).includes(id), winners.includes(member), member)
    }
  }
  assert.ok(polls > 25 * members.length, `并发查询不足：${polls}`)
  // 券有余量时重复领取：失败后仍是原来的一条记录。
  const id = await create(5)
  await succeed('claim', id, 'dup')
  const original = await list('dup')
  const repeated = await Promise.all(Array.from({ length: 10 }, () => app.claim(id, 'dup')))
  for (const result of repeated) assert.deepEqual(result, { status: 409, body: { error: '已领取过' } })
  assert.deepEqual(await list('dup'), original)
  assert.deepEqual(await app.membersOf(id), ['dup'])
})

// 每张券只由一个循环反复取消与领取，因此任何时刻都知道它是已提交、已取消还是正在变化。
// 查询开始与结束时版本相同且不在变化中，结果就必须与该状态一致。
test('[REQ-004] INV-01 两个服务实例上持续领取与取消：每次查询都与已提交的状态一致', { timeout: 60_000 }, async () => {
  const second = await startServer('req004-second', database.url)
  try {
    const coupons = []
    for (let i = 0; i < 6; i++) {
      const id = await create(2)
      await succeed('claim', id, 'other')
      if (i % 2) await succeed('claim', id, 'm1')
      coupons.push({ id, held: i % 2 === 1, busy: false, version: 0, writes: 0 })
    }
    const fixed = await create(1, '始终持有')
    await succeed('claim', fixed, 'm1')
    const soldOut = await create(1, '始终领不到')
    await succeed('claim', soldOut, 'other')

    const checked = { held: 0, absent: 0, overlapped: 0 }
    const deadline = Date.now() + 20_000
    let failed = false
    const enough = () => coupons.every((coupon) => coupon.writes >= 60) && checked.held >= 200 && checked.absent >= 200 && checked.overlapped >= 50
    const loop = async (step) => {
      try {
        while (!failed && !enough() && Date.now() < deadline) await step()
      } catch (error) {
        failed = true
        throw error
      }
    }
    const writer = (coupon, i) => async () => {
      coupon.busy = true
      coupon.version++
      await succeed(coupon.held ? 'cancel' : 'claim', coupon.id, 'm1', coupon.writes % 2 ? app : second)
      coupon.held = !coupon.held
      coupon.busy = false
      coupon.writes++
      await new Promise((resolve) => setTimeout(resolve, (i * 3 + coupon.writes) % 12))
    }
    const reader = (server) => async () => {
      const start = coupons.map(({ version, busy, held }) => ({ version, busy, held }))
      const found = new Set(ids(await list('m1', server)))
      assert.ok(found.has(fixed) && !found.has(soldOut), `${[...found]}`)
      coupons.forEach((coupon, i) => {
        if (start[i].busy || coupon.version !== start[i].version) return void checked.overlapped++
        assert.equal(found.has(coupon.id), start[i].held, `券 ${coupon.id} 已${start[i].held ? '领取' : '取消'}，查询结果不符`)
        checked[start[i].held ? 'held' : 'absent']++
      })
    }
    const loser = async () => assert.equal((await app.claim(soldOut, 'm1')).status, 409)
    const results = await Promise.allSettled([
      ...coupons.map((coupon, i) => loop(writer(coupon, i))),
      ...[app, app, second, second].map((server) => loop(reader(server))), loop(loser)
    ])
    for (const result of results) if (result.status === 'rejected') throw result.reason
    assert.ok(enough(), `并发不足：${JSON.stringify({ checked, writes: coupons.map(({ writes }) => writes) })}`)

    // 写入停止后，查询结果、预期状态与数据库三者一致。
    const items = await list('m1')
    assert.deepEqual(items, await stored('m1'))
    assert.deepEqual(ids(items).sort((a, b) => a - b), [...coupons.filter(({ held }) => held).map(({ id }) => id), fixed])
    for (const { id, held } of coupons) assert.deepEqual(await app.membersOf(id), held ? ['m1', 'other'] : ['other'])
  } finally {
    await second.stop()
  }
})

test('[REQ-004] INV-01 查询中途数据库断开：返回 500 而不是空列表，之后恢复', async () => {
  const id = await create()
  await succeed('claim', id, 'm1')
  const expected = await list('m1')
  const holder = await app.db.connect()
  let result
  try {
    await holder.query('BEGIN')
    await holder.query('LOCK TABLE claims IN ACCESS EXCLUSIVE MODE')
    const pending = app.call('GET', pathOf('m1')).catch((error) => ({ status: `连接断开：${error.message}` }))
    const [blocked] = await waitForBlocked(app.db, 1)
    await holder.query('SELECT pg_terminate_backend($1)', [blocked.pid])
    result = await pending
  } finally {
    await holder.query('ROLLBACK')
    holder.release()
  }
  assert.deepEqual(result, SERVER_ERROR)
  assert.equal(app.child.exitCode, null)
  assert.deepEqual(await list('m1'), expected)
})

test('[REQ-004] INV-02 合法与不合法的查询都不改变 coupons 与 claims', async () => {
  for (let i = 0; i < 4; i++) await succeed('claim', await create(3), 'm1')
  await succeed('claim', 1, 'm2')
  // 含 xmin 与 ctid，内容不变但行被改写也能发现。
  const snapshot = async () => {
    const { rows: [row] } = await app.db.query(`SELECT
      (SELECT json_agg(json_build_array(xmin, ctid, c) ORDER BY id)::text FROM coupons c) AS coupons,
      (SELECT json_agg(json_build_array(xmin, ctid, c) ORDER BY coupon_id, member_id)::text FROM claims c) AS claims`)
    return row
  }
  const original = await snapshot()
  assert.ok(original.coupons && original.claims)
  const legal = ['m1', ' m2 ', '无记录', "m1'; DELETE FROM claims; --", "x' OR '1'='1"]
  const queryAll = (server) => Promise.all([
    ...legal.map((member) => list(member, server)),
    ...ILLEGAL.map(async (query) => assert.equal((await server.call('GET', `/claims${query}`)).status, 400, query))
  ])
  for (let round = 0; round < 3; round++) await queryAll(app)
  assert.deepEqual(await snapshot(), original)

  // 数据库只允许只读事务时，查询仍然成功，说明它没有任何写操作。
  const readOnly = await startServer('req004-readonly', withOptions('-c default_transaction_read_only=on'))
  try {
    assert.deepEqual(await readOnly.claim(1, 'm3'), SERVER_ERROR)
    await queryAll(readOnly)
    assert.deepEqual(await list('m1', readOnly), await list('m1'))
  } finally {
    await readOnly.stop()
  }
  assert.deepEqual(await snapshot(), original)
})
