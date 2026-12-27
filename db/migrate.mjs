// 按文件名顺序执行 db/migrations/*.sql，每个文件只执行一次。
import { readdirSync, readFileSync } from 'node:fs'
import pg from 'pg'
import { required } from '../src/env.mjs'

const dir = new URL('./migrations/', import.meta.url)
const client = new pg.Client({ connectionString: required('DATABASE_URL') })
await client.connect()
try {
  await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)')
  const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((row) => row.name))
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.sql')).sort()) {
    if (done.has(name)) continue
    await client.query('BEGIN')
    await client.query(readFileSync(new URL(name, dir), 'utf8'))
    await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name])
    await client.query('COMMIT')
    console.log(`已执行迁移 ${name}`)
  }
} finally {
  await client.end()
}
