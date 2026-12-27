import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'

// 端口 0 表示由系统分配，避免与本 Worktree 已启动的服务冲突。
test('服务能启动，健康检查返回 200', { timeout: 20_000 }, async (t) => {
  const server = spawn(process.execPath, ['src/server.mjs'], {
    env: { ...process.env, BACKEND_PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit']
  })
  t.after(() => server.kill())
  const url = await new Promise((resolve, reject) => {
    let output = ''
    server.stdout.on('data', (chunk) => {
      output += chunk
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+/)
      if (match) resolve(match[0])
    })
    server.once('exit', (code) => reject(new Error(`服务提前退出，退出码 ${code}`)))
  })
  const response = await fetch(`${url}/health`)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { status: 'broken' })
})
