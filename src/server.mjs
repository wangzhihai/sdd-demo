import pg from 'pg'
import { createApp } from './app.mjs'
import { required } from './env.mjs'

const pool = new pg.Pool({ connectionString: required('DATABASE_URL') })
const port = Number(required('BACKEND_PORT'))
const server = createApp(pool).listen(port, '127.0.0.1', () =>
  console.log(`服务已启动：http://127.0.0.1:${server.address().port}`))
