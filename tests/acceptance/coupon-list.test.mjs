// REQ-003 优惠券列表：端到端验收，使用真实服务进程与真实 PostgreSQL。
// 列表返回系统中的全部优惠券，因此使用独立数据库，不受其他测试文件残留或正在写入的数据影响。
import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { createDatabase, startServer } from './support.mjs'

let database, app
before(async () => {
  database = await createDatabase('req003')
  app = await startServer('req003-server', database.url)
})
after(async () => {
  await app?.stop()
  await database?.drop()
})
// 编号从 1 重新开始，使数据跨过 9 → 10，按文本排序的错误实现会暴露。
beforeEach(() => app.db.query('TRUNCATE coupons, claims RESTART IDENTITY'))

const newestFirst = (coupons) => [...coupons].sort((a, b) => b.id - a.id)
const ids = (coupons) => coupons.map((coupon) => coupon.id)

// 按响应自身的 total、page、pageSize 计算这一页应有的数量。
const expectedLength = ({ total, page, pageSize }) => Math.min(pageSize, Math.max(0, total - (page - 1) * pageSize))

// 查询列表，并核对任何成功响应都必须满足的约定。
async function list(query = '', server = app) {
  const { status, body } = await server.call('GET', `/coupons${query}`)
  assert.equal(status, 200, `${query} ${JSON.stringify(body)}`)
  assert.deepEqual(Object.keys(body).sort(), ['items', 'page', 'pageSize', 'total'])
  const params = new URLSearchParams(query)
  assert.strictEqual(body.page, Number(params.get('page') ?? 1), query)
  assert.strictEqual(body.pageSize, Number(params.get('pageSize') ?? 20), query)
  assert.ok(Number.isInteger(body.total) && body.total >= 0, `total=${JSON.stringify(body.total)}`)
  assert.equal(body.items.length, expectedLength(body), `${query} 返回 ${body.items.length} 张，total=${body.total}`)
  body.items.forEach((item, i) => {
    assert.deepEqual(Object.keys(item).sort(), ['claimed', 'id', 'name', 'stock'])
    if (i > 0) assert.ok(body.items[i - 1].id > item.id, `${query} 未按编号从大到小排列：${ids(body.items)}`)
    if (params.get('available') === 'true') assert.ok(item.claimed < item.stock, JSON.stringify(item))
  })
  return body
}

// 通过接口创建一张券，并由 claimed 个会员领取。
async function create(stock, claimed = 0, name = '列表验收') {
  const { status, body } = await app.call('POST', '/coupons', { name, stock })
  assert.equal(status, 201)
  for (let i = 0; i < claimed; i++) assert.equal((await app.claim(body.id, `m${i}`)).status, 201)
  return { ...body, claimed }
}

async function createMany(count, stockOf = () => [1, 0]) {
  const coupons = []
  for (let i = 0; i < count; i++) coupons.push(await create(...stockOf(i)))
  return coupons
}

test('[REQ-003] AC-01 默认分页：编号最大的 20 张，按编号从大到小', async () => {
  const names = ['引号 " \' \\ 与换行\n', '<b>&amp;</b>', '🎫 全角　空格', '%_; DROP TABLE coupons', 'null']
  const coupons = await createMany(25, (i) => [i % 4, 0, names[i % names.length]])
  // 更新较早的券，使物理存储顺序与编号顺序不同。
  for (const coupon of coupons.filter(({ stock }) => stock > 1)) {
    assert.equal((await app.claim(coupon.id, 'late')).status, 201)
    coupon.claimed = 1
  }
  const body = await list()
  assert.deepEqual(body, { items: newestFirst(coupons).slice(0, 20), total: 25, page: 1, pageSize: 20 })
  for (const item of body.items) {
    assert.deepEqual(await app.call('GET', `/coupons/${item.id}`), { status: 200, body: item })
  }
})

test('[REQ-003] AC-01 只传部分参数时其余取默认值，未约定的参数被忽略', async () => {
  const items = newestFirst(await createMany(23))
  assert.deepEqual(await list('?page=2'), { items: items.slice(20), total: 23, page: 2, pageSize: 20 })
  assert.deepEqual(await list('?pageSize=3'), { items: items.slice(0, 3), total: 23, page: 1, pageSize: 3 })
  const first = await list()
  for (const query of ['?', '?sort=asc&sort=desc&q=', '?Page=0&PAGESIZE=0&Available=x&page_size=0', '?page%5B%5D=0']) {
    assert.deepEqual(await app.call('GET', `/coupons${query}`), { status: 200, body: first }, query)
  }
})

test('[REQ-003] AC-02 逐页浏览：不重复、不遗漏，各页 total 相同', async () => {
  const items = newestFirst(await createMany(21, (i) => [2, i % 3]))
  // 依次为：每页一张、恰好整除、最后一页不满、恰好一页、一页有余。
  for (const pageSize of [1, 7, 8, 21, 100]) {
    const pages = Math.ceil(items.length / pageSize)
    const seen = []
    for (let page = 1; page <= pages; page++) {
      const body = await list(`?page=${page}&pageSize=${pageSize}`)
      assert.equal(body.total, items.length)
      seen.push(...body.items)
    }
    assert.deepEqual(seen, items, `pageSize=${pageSize}`)
    assert.deepEqual((await list(`?page=${pages + 1}&pageSize=${pageSize}`)).items, [])
  }
})

test('[REQ-003] AC-03 没有数据的页：200 与空数组，total 为实际总数', async () => {
  const empty = (total, page, pageSize) => ({ items: [], total, page, pageSize })
  assert.deepEqual(await list(), empty(0, 1, 20))
  assert.deepEqual(await list('?available=true&page=3&pageSize=5'), empty(0, 3, 5))
  await createMany(4, (i) => [1, i % 2]) // 4 张中有 2 张已领完
  for (const [page, pageSize] of [[2, 4], [2, 20], [5, 1], [1000000, 1], [1000000, 100]]) {
    const query = `?page=${page}&pageSize=${pageSize}`
    assert.deepEqual(await list(query), empty(4, page, pageSize))
    assert.deepEqual(await list(`${query}&available=true`), empty(2, page, pageSize))
  }
  // 筛选后为 2 张：不筛选时有数据的第 2 页，筛选后没有数据。
  assert.deepEqual(await list('?page=2&pageSize=2&available=true'), empty(2, 2, 2))
  // 有券，但没有一张符合条件。
  await app.db.query('TRUNCATE coupons, claims RESTART IDENTITY')
  await createMany(3, (i) => [i, i])
  assert.deepEqual(await list('?available=true'), empty(0, 1, 20))
})

test('[REQ-003] AC-04 参数不合法：返回 400，并指明出错的参数名', async () => {
  await create(1)
  const rejected = async (query, key) => {
    const { status, body } = await app.call('GET', `/coupons?${query}`)
    assert.equal(status, 400, `${query} ${JSON.stringify(body)}`)
    assert.deepEqual(Object.keys(body), ['error'], query)
    // 完整匹配参数名，避免把 pageSize 的提示当作 page 的提示。
    assert.deepEqual(body.error.match(/pageSize|page|available/g), [key], `${query} ${body.error}`)
  }
  const notInteger = ['', '%20', '0', '00', '-1', '-0', '01', '%2B1', '+1', '1+', '%201', '1%0A', '1%00', '1.0', '1.', '1.5',
    '1e1', '0x1', '1,2', '1_0', 'abc', 'NaN', 'null', 'true', 'Infinity', '%EF%BC%91', '%D9%A1', '1;SELECT%201',
    '9007199254740993', '18446744073709551617', '9'.repeat(400)]
  const invalid = {
    page: [...notInteger, '1000001'],
    pageSize: [...notInteger, '101', '1000000'],
    available: ['', '%20', 'TRUE', 'True', 'False', '1', '0', 'yes', 'null', '%20true', 'true%20', 'true%0A', 'truefalse', 'true,false']
  }
  const valid = { page: '1', pageSize: '1', available: 'true' }
  for (const [key, values] of Object.entries(invalid)) {
    await rejected(key, key) // 只有参数名，没有等号
    for (const value of values) await rejected(`${key}=${value}`, key)
    // 重复出现：值相同、一个为空、参数名经过编码、被其他参数隔开。
    const encoded = `%${key.charCodeAt(0).toString(16)}${key.slice(1)}`
    for (const query of [`${key}=${valid[key]}&${key}=${valid[key]}`, `${key}=${valid[key]}&${key}=`, `${key}&${key}`,
      `${key}=${valid[key]}&${encoded}=${valid[key]}`, `${key}=${valid[key]}&x=1&${key}=${valid[key]}`]) {
      await rejected(query, key)
    }
    // 其他参数合法时，仍指出真正出错的参数。
    const others = Object.entries(valid).filter(([other]) => other !== key).map((pair) => pair.join('='))
    await rejected([...others, `${key}=x`].join('&'), key)
  }
})

test('[REQ-003] AC-04 边界上的合法值可以接受', async () => {
  const [coupon] = await createMany(1)
  for (const query of ['?page=1', '?pageSize=1', '?pageSize=100', '?page=1&pageSize=100&available=true', '?available=false']) {
    assert.deepEqual((await list(query)).items, [coupon], query)
  }
  assert.deepEqual((await list('?page=1000000')).items, [])
})

test('[REQ-003] AC-05 筛选还有名额的券：total 与分页按筛选后的结果计算', async () => {
  // 依次为：未领取、领取一部分、已领完、库存为 0。
  const kinds = [[2, 0], [3, 2], [2, 2], [0, 0]]
  const coupons = await createMany(24, (i) => kinds[i % kinds.length])
  const open = newestFirst(coupons).filter(({ stock, claimed }) => claimed < stock)
  assert.equal(open.length, 12)
  assert.deepEqual(await list('?available=true'), { items: open, total: 12, page: 1, pageSize: 20 })
  for (let page = 1; page <= 4; page++) {
    assert.deepEqual(await list(`?available=true&pageSize=5&page=${page}`),
      { items: open.slice((page - 1) * 5, page * 5), total: 12, page, pageSize: 5 })
  }
})

test('[REQ-003] AC-06 不传 available 与 available=false 相同，都包含全部优惠券', async () => {
  const items = newestFirst(await createMany(9, (i) => [[2, 1], [1, 1], [0, 0]][i % 3]))
  for (const query of ['', 'pageSize=4&page=2', 'pageSize=4&page=3', 'page=9']) {
    const omitted = await list(`?${query}`)
    assert.equal(omitted.total, items.length)
    assert.deepEqual(await list(`?available=false&${query}`), omitted)
  }
  assert.deepEqual((await list()).items, items)
})

test('[REQ-003] AC-07 名额变化后立即生效：领完后消失，取消领取后重新出现', async () => {
  const [older, last, newer] = await createMany(3, (i) => (i === 1 ? [2, 1] : [5, 0]))
  // 另一个服务实例也必须立即看到变化。
  const second = await startServer('req003-second', database.url)
  try {
    const expectItems = async (items) => {
      for (const server of [app, second]) {
        assert.deepEqual(await list('?available=true', server), { items, total: items.length, page: 1, pageSize: 20 })
      }
    }
    await expectItems([newer, last, older])
    assert.equal((await app.claim(last.id, 'winner')).status, 201)
    await expectItems([newer, older])
    assert.equal((await app.claim(last.id, 'late')).status, 409)
    await expectItems([newer, older])
    assert.deepEqual((await list()).items, [newer, { ...last, claimed: 2 }, older])
    assert.equal((await app.cancel(last.id, 'winner')).status, 200)
    await expectItems([newer, last, older])
  } finally {
    await second.stop()
  }
})

test('[REQ-003] INV-01 与创建、领取、取消并发：每次响应的 items 与 total 一致', { timeout: 60_000 }, async () => {
  // 读写使用不同的服务进程，避免共用连接池而串行化。
  const reader = await startServer('req003-reader', database.url)
  const deadline = Date.now() + 30_000
  const writes = { create: 0, claim: 0, cancel: 0 }
  const queries = [true, false].flatMap((available) => [100, 10, 3].map((pageSize) => ({ available, pageSize, changes: 0 })))
  // 每种查询都观察到足够多次 total 变化才结束，否则并发没有真正发生，断言没有意义。
  const enough = () => queries.every(({ changes }) => changes >= 100) && Object.values(writes).every((count) => count >= 100)
  let stopped = false
  const running = () => !stopped && !enough() && Date.now() < deadline
  const loop = async (step) => {
    try {
      while (running()) await step()
    } catch (error) {
      stopped = true
      throw error
    }
  }
  const write = async (action, expected, request) => {
    const { status } = await request
    assert.ok(expected.includes(status), `${action} 返回 ${status}`)
    if (status < 300) writes[action]++
  }

  let latest = 0
  const creator = async () => {
    const { status, body } = await app.call('POST', '/coupons', { name: '并发', stock: writes.create % 3 })
    assert.equal(status, 201)
    writes.create++
    latest = body.id
  }
  // 多个会员争抢最新的券，使其很快领完。
  const grabber = (member) => () => write('claim', [201, 409, 404], app.claim(latest, member))
  // 反复领完又退回同一张券，使 available=true 的总数上下变化。
  const toggler = (id) => async () => {
    await write('claim', [201], app.claim(id, 'toggle'))
    await write('cancel', [200], app.cancel(id, 'toggle'))
  }
  // 总是查询上次得知的最后一页：这一页不满，items 数量随 total 变化，两者不同步就会暴露。
  const watcher = (watch) => {
    let total
    return async () => {
      const page = Math.max(1, Math.ceil((total ?? 0) / watch.pageSize))
      const body = await list(`?page=${page}&pageSize=${watch.pageSize}&available=${watch.available}`, reader)
      if (total !== undefined && body.total !== total) watch.changes++
      total = body.total
    }
  }

  try {
    const toggled = await createMany(4)
    const results = await Promise.allSettled([
      loop(creator), ...['a', 'b'].map((member) => loop(grabber(member))),
      ...toggled.map(({ id }) => loop(toggler(id))), ...queries.map((query) => loop(watcher(query)))
    ])
    for (const result of results) if (result.status === 'rejected') throw result.reason
    assert.ok(enough(), `并发不足：${JSON.stringify({ writes, queries })}`)
    // 写入停止后，列表与数据库一致。
    for (const available of [true, false]) {
      const { rows } = await app.db.query(
        `SELECT id, name, stock, claimed FROM coupons ${available ? 'WHERE claimed < stock' : ''} ORDER BY id DESC`)
      const body = await list(`?pageSize=100&available=${available}`, reader)
      assert.deepEqual(body, { items: rows.slice(0, 100), total: rows.length, page: 1, pageSize: 100 })
    }
  } finally {
    await reader.stop()
  }
})

test('[REQ-003] INV-02 查询不改变 coupons 与 claims', async () => {
  await createMany(6, (i) => [i % 3, i % 3 ? 1 : 0])
  const snapshot = async () => {
    const { rows: [row] } = await app.db.query(`SELECT
      (SELECT json_agg(c ORDER BY id)::text FROM coupons c) AS coupons,
      (SELECT json_agg(c ORDER BY coupon_id, member_id)::text FROM claims c) AS claims`)
    return row
  }
  const original = await snapshot()
  assert.ok(original.coupons && original.claims)
  const legal = ['', '?page=2&pageSize=2', '?available=true', '?available=false&pageSize=100', '?page=1000000', '?x=1']
  const illegal = ['?page=0', '?pageSize=101', '?available=', '?page=1&page=2', '?page=1;DELETE%20FROM%20claims',
    "?available=true'%20OR%20'1'='1"]
  for (let round = 0; round < 3; round++) {
    await Promise.all([
      ...legal.map((query) => list(query)),
      ...illegal.map(async (query) => assert.equal((await app.call('GET', `/coupons${query}`)).status, 400, query))
    ])
  }
  assert.deepEqual(await snapshot(), original)

  // 数据库只允许只读事务时，查询仍然成功，说明它没有任何写操作。
  const url = new URL(database.url)
  url.searchParams.set('options', '-c default_transaction_read_only=on')
  const readOnly = await startServer('req003-readonly', url.href)
  try {
    assert.equal((await readOnly.call('POST', '/coupons', { name: '写入应失败', stock: 1 })).status, 500)
    for (const query of legal) assert.deepEqual(await list(query, readOnly), await list(query), query)
  } finally {
    await readOnly.stop()
  }
  assert.deepEqual(await snapshot(), original)
})
