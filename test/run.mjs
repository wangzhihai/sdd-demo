// 运行指定目录下的 *.test.mjs。Node 自带的测试器找不到用例时退出码为 0，因此在这里检查。
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const files = process.argv.slice(2).flatMap((dir) =>
  existsSync(dir) ? readdirSync(dir, { recursive: true }).filter((file) => file.endsWith('.test.mjs')).map((file) => join(dir, file)) : [])
if (files.length === 0) {
  console.error(`没有找到测试用例：${process.argv.slice(2).join('、')}`)
  process.exit(1)
}
process.exit(spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' }).status ?? 1)
