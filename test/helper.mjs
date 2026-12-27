import pg from 'pg'
import { createApp } from '../src/app.mjs'
import { required } from '../src/env.mjs'

// 使用随机端口，可与已启动的服务同时运行。
export async function startApp({ connectionTimeoutMillis, options } = {}) {
  const pool = new pg.Pool({ connectionString: required('DATABASE_URL'), connectionTimeoutMillis, options })
  const server = createApp(pool)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (method, path, body) => {
    const response = await fetch(base + path, { method, body: body && JSON.stringify(body) })
    return { status: response.status, body: await response.json() }
  }
  const stop = async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await pool.end()
  }
  return { pool, call, stop, base }
}
