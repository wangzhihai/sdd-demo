#!/usr/bin/env node
// SDD 最小质量门禁：证据双基线、审验报告、验收矩阵与验收测试保护（规范 v2.1 第 04、05 章）。只读：不修改仓库、不联网、无第三方依赖。
import { execFileSync, spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const USAGE = `用法: node sdd-check-baseline.mjs [<req-id>] --phase <integrate|uat|merge> [选项]

  <req-id>            如 req-001-coupon；省略时从 feat/<req-id> 分支名推断
  --phase integrate   每轮实现结束后、合并或送审前使用，须传 --base 与 --head；不需要需求号
  --phase uat         提交人工验收前、归档前使用（需求尚未归档）
  --phase merge       归档后、合入主干前使用（必须已归档）；CI 合入门禁用这个
  --main <ref>        同时检查该主干引用已包含在 Verified SHA 中，如 origin/main
  --head <ref>        被检查的提交，默认 HEAD；integrate 阶段为实现结果提交
  --base <sha>        仅 integrate：本轮实现开始前的派发基线
  --verified <sha>    默认读取已提交的 delivery.md；同时提供时两者必须一致
  --spec <sha>        同上
  --json              输出 JSON

退出码: 0 通过；1 不通过；2 参数或环境错误，无法判断`

const FROZEN = ['proposal.md', 'design.md', 'specs']
const MUTABLE = ['delivery.md', 'tasks.md', 'evidence/']
// 第三项为 Android 原生验收测试：任意模块 src/androidTest（含变体，如 androidTestDebug）下名为 acceptance 的包。
const IMPLEMENTER_READONLY = [/^tests\/acceptance\//, /^openspec\//, /(^|\/)src\/androidTest\w*\/(.+\/)?acceptance\//]

class UsageError extends Error {}

let root = process.cwd()

function git(...args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024
    })
  } catch (error) {
    throw new UsageError(`git ${args[0]} 执行失败：${String(error.stderr || error.message).trim()}`)
  }
}

function gitOk(...args) {
  return spawnSync('git', args, { cwd: root, stdio: 'ignore' }).status === 0
}

function isAncestor(a, b) {
  const { status } = spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: root, stdio: 'ignore' })
  if (status !== 0 && status !== 1) throw new UsageError(`无法判断 ${short(a)} 与 ${short(b)} 的先后关系`)
  return status === 0
}

const nul = (text) => text.split('\0').filter(Boolean)
const short = (sha) => sha.slice(0, 10)

// 关闭重命名识别并强制显示子模块，避免改动因合并显示或本机配置而漏报。
function changed(from, to) {
  return nul(git('diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', from, to, '--'))
}

function listFiles(commit, path) {
  return nul(git('ls-tree', '-r', '-z', '--name-only', commit, '--', path))
}

function readFile(commit, path) {
  return gitOk('cat-file', '-e', `${commit}:${path}`) ? git('show', `${commit}:${path}`) : undefined
}

// 用“相对路径 -> 模式与对象 ID”表示冻结内容，目录被归档移动后仍可比较。
function frozenContent(commit, dir) {
  const entries = new Map()
  const paths = FROZEN.map((name) => `${dir}/${name}`)
  for (const row of nul(git('ls-tree', '-r', '-z', commit, '--', ...paths))) {
    const tab = row.indexOf('\t')
    entries.set(row.slice(tab + 1 + dir.length + 1), row.slice(0, tab))
  }
  return entries
}

function resolveCommit(ref, label) {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], {
    cwd: root,
    encoding: 'utf8'
  })
  if (result.status !== 0) {
    const shallow = git('rev-parse', '--is-shallow-repository').trim() === 'true'
    throw new UsageError(
      `${label} ${ref} 不存在于本地仓库${shallow ? '；当前是浅克隆，请拉取完整历史（如 fetch-depth: 0）' : ''}`
    )
  }
  return result.stdout.trim()
}

function recordedSha(delivery, name) {
  const found = new Set()
  for (const line of delivery.split('\n')) {
    const match = line.match(/^\s*-\s+\*\*[^*]*\*\*\s*[：:]\s*`([0-9a-fA-F]{7,64})`/)
    if (match && line.slice(0, line.indexOf('`')).includes(name)) found.add(match[1].toLowerCase())
  }
  if (found.size > 1) throw new UsageError(`delivery.md 中有多个不同的 ${name}：${[...found].join('、')}`)
  return [...found][0]
}

function chooseSha(name, argument, delivery, problems) {
  if (argument !== undefined) requireSha(name, argument)
  const recorded = delivery === undefined ? undefined : recordedSha(delivery, name)
  if (!argument && !recorded) {
    throw new UsageError(`找不到 ${name}：请在 delivery.md 中按附录 D 填写并提交，或用参数传入`)
  }
  const sha = resolveCommit(argument ?? recorded, name)
  if (argument && recorded && resolveCommit(recorded, name) !== sha) {
    problems.push(`${name} 参数与 delivery.md 记录的 ${recorded} 不一致`)
  }
  return sha
}

function inferReqId() {
  const branch =
    process.env.GITHUB_HEAD_REF ||
    process.env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME ||
    git('rev-parse', '--abbrev-ref', 'HEAD').trim()
  const match = branch.match(/^feat\/(.+)$/)
  if (!match) throw new UsageError(`无法从分支名 ${branch} 推断需求号，请显式传入 <req-id>`)
  return match[1]
}

function requireSha(name, value) {
  if (!/^[0-9a-f]{7,64}$/i.test(value)) throw new UsageError(`${name} 必须是提交 SHA，不能是分支或标签：${value}`)
}

// 提取冻结规格中的场景编号。修改旧规则时，规格会带上其他需求的编号，因此用“需求号 + 编号”作键。
function specScenarios(commit, dir, capabilities) {
  const ids = new Set()
  const problems = []
  let expectsScenario = false
  for (const name of capabilities) {
    let fenced = false
    for (const line of readFile(commit, `${dir}/specs/${name}/spec.md`).split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
      if (fenced) continue
      if (/^##\s+(ADDED|MODIFIED)\s+Requirements/i.test(line)) expectsScenario = true
      const title = line.match(/^####\s+Scenario:\s*(.*)$/i)?.[1].trim()
      if (title === undefined) continue
      const match = title.match(/^\[([^\]]+)\]\s*((?:AC|INV)-\d+)(?!\d)/)
      if (!match) {
        problems.push(`${name}：场景标题缺少“[需求号] AC-XX / INV-XX”编号：${title}`)
        continue
      }
      const id = `[${match[1].trim()}] ${match[2]}`
      if (ids.has(id)) problems.push(`冻结规格中编号重复：${id}`)
      ids.add(id)
    }
  }
  if (expectsScenario && ids.size === 0 && problems.length === 0) problems.push('冻结规格中没有任何带编号的场景')
  return { ids, problems }
}

const cells = (line) =>
  line.trim().replace(/^\|/, '').replace(/(?<!\\)\|\s*$/, '').split(/(?<!\\)\|/).map((cell) => cell.trim())
const plain = (cell) => cell.replace(/^[*`\s]+|[*`\s]+$/g, '')

// 读取首列为“编号”的验收矩阵；按表头定位列，不依赖列顺序。
function readMatrix(delivery) {
  const rows = []
  let columns
  for (const line of delivery.split('\n')) {
    if (!line.trim().startsWith('|')) {
      columns = undefined
      continue
    }
    const row = cells(line)
    if (row.every((cell) => /^:?-+:?$/.test(cell))) continue
    if (plain(row[0]) === '编号') {
      columns = { status: row.findIndex((c) => plain(c) === '状态'), evidence: row.findIndex((c) => c.includes('证据')) }
      if (columns.status < 0 || columns.evidence < 0) throw new UsageError('验收矩阵缺少“状态”或“证据”列')
    } else if (columns) {
      rows.push({ id: plain(row[0]), status: plain(row[columns.status] ?? ''), evidence: row[columns.evidence] ?? '' })
    }
  }
  return rows
}

function evidenceProblems(commit, dir, text) {
  if (!text) return ['证据为空']
  if (/<[^>]+>/.test(text)) return ['证据仍是模板占位符']
  const problems = []
  const files = []
  // 反引号内的路径可含空格，其余按空白和标点截断。
  const rest = text.replace(/`([^`]*)`/g, (whole, code) => {
    if (!code.startsWith('evidence/')) return ` ${code} `
    files.push(code)
    return ' '
  })
  files.push(...(rest.match(/(?<![\w./-])evidence\/[^\s,，;；、。()（）|]+/g) ?? []))
  for (const file of files) {
    const path = `${dir}/${file}`
    const size = file.split('/').includes('..')
      ? undefined
      : spawnSync('git', ['cat-file', '-s', `${commit}:${path}`], { cwd: root, encoding: 'utf8' })
    if (size?.status !== 0 || !listFiles(commit, path).includes(path)) problems.push(`证据文件未提交：${file}`)
    else if (Number(size.stdout) === 0) problems.push(`证据文件为空：${file}`)
  }
  const exits = [...rest.matchAll(/\bexit(?:\s*code)?\s*[=:：]?\s*(\d+)/gi)].map((match) => Number(match[1]))
  if (exits.some((code) => code !== 0)) problems.push('证据中的退出码不为 0')
  if (files.length === 0 && exits.length === 0 && !/https?:\/\/\S+/.test(rest)) {
    problems.push('证据须包含退出码（如 exit 0）、evidence/ 文件或 CI 链接')
  }
  return problems
}

function checkMatrix(check, delivery, scenarios, ownTag, head, dir) {
  const missing = [...scenarios.problems]
  const status = []
  const evidence = []
  const seen = new Set()
  const rows = readMatrix(delivery)
  if (rows.length === 0) missing.push('delivery.md 中没有验收矩阵（首列为“编号”的表格）')
  for (const row of rows) {
    const match = row.id.match(/^(?:\[([^\]]+)\]\s*)?((?:AC|INV)-\d+)$/)
    if (!match) {
      missing.push(`无法识别的编号：${row.id || '（空）'}`)
      continue
    }
    const id = `[${(match[1] ?? ownTag ?? '').trim()}] ${match[2]}`
    if (seen.has(id)) missing.push(`矩阵中编号重复：${id}`)
    else if (!scenarios.ids.has(id)) missing.push(`冻结规格中没有该编号：${id}`)
    seen.add(id)
    if (row.status !== '通过') status.push(`${id}：${row.status || '（空）'}`)
    evidence.push(...evidenceProblems(head, dir, row.evidence).map((problem) => `${id}：${problem}`))
  }
  for (const id of scenarios.ids) if (!seen.has(id)) missing.push(`矩阵遗漏：${id}`)
  check('matrix', '验收矩阵覆盖全部 AC / INV', missing)
  check('status', '每个 AC / INV 的状态均为“通过”', status)
  check('evidence', '每个 AC / INV 都有已提交的证据', evidence)
}

// 审验报告是 evidence/ 中写明双基线的 .md 文件，文件名不限；只取“Verified SHA：`…`”开头的行，不采信正文中的提及。
function readReports(commit, dir) {
  const reports = []
  const problems = []
  for (const path of listFiles(commit, `${dir}/evidence`).filter((name) => name.endsWith('.md'))) {
    const text = readFile(commit, path)
    const find = (name) => {
      const line = new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?${name}(?:\\*\\*)?\\s*[：:]\\s*(?:\\*\\*)?\\s*\`([0-9a-f]{7,64})\``, 'gim')
      return [...new Set([...text.matchAll(line)].map((match) => match[1].toLowerCase()))]
    }
    const verified = find('Verified SHA')
    const spec = find('Spec SHA')
    if (verified.length > 1 || spec.length > 1) problems.push(`${path} 写有多个不同的基线，无法采信`)
    else if (verified.length && spec.length) reports.push({ verified: verified[0], spec: spec[0] })
  }
  return { reports, problems }
}

// 自动合并且双方没有改同一文件时，合并结果中的每个文件必然与改过它的一方相同；据此识别夹带或丢弃的改动。
function mergeProblems(commit, [ours, theirs], main) {
  const name = `合并提交 ${short(commit)}`
  if (!main) throw new UsageError(`${name} 之后没有重新审验，须传入 --main 才能判断它是否只合入了主干`)
  if (!isAncestor(theirs, main)) return [`${name} 的来源不是主干`]
  const base = git('merge-base', ours, theirs).trim()
  const own = new Set(changed(base, ours))
  const incoming = new Set(changed(base, theirs))
  const both = [...incoming].filter((path) => own.has(path))
  const extra = new Set([
    ...changed(ours, commit).filter((path) => !incoming.has(path)),
    ...changed(theirs, commit).filter((path) => !own.has(path))
  ])
  return [
    ...both.map((path) => `${name} 中，主干与本需求都改过：${path}`),
    ...[...extra].map((path) => `${name} 的结果与两边都不一致：${path}`)
  ]
}

// Verified SHA 须由审验报告写明；唯一例外是此后只合入了互不影响的主干改动。
function reportProblems({ head, dir, spec, verified, main, allowed }) {
  const { reports, problems } = readReports(head, dir)
  const current = reports.filter((report) => spec.startsWith(report.spec))
  if (current.length === 0) return [...problems, 'evidence/ 中没有针对当前 Spec SHA 的审验报告（须为 .md，并写明 Verified SHA 与 Spec SHA）']
  const reported = (commit) => current.some((report) => commit.startsWith(report.verified))
  if (reported(verified)) return []
  const between = []
  for (const row of git('rev-list', '--first-parent', '--parents', verified, `^${spec}`).split('\n').filter(Boolean)) {
    const [commit, ...parents] = row.split(' ')
    if (reported(commit)) {
      return between.flatMap(([sha, from]) => {
        if (from.length === 2) return mergeProblems(sha, from, main)
        if (from.length !== 1) return [`合并提交 ${short(sha)} 有多个来源，无法核对`]
        return changed(from[0], sha).filter((path) => !allowed(path)).map((path) => `审验报告之后的提交 ${short(sha)} 改动了 ${path}`)
      })
    }
    between.push([commit, parents])
  }
  const known = [...new Set(current.map((report) => short(report.verified)))].join('、')
  return [...problems, `审验报告写的是 ${known}，与 Verified SHA ${short(verified)} 对不上`]
}

function runIntegrate(values, reqId) {
  if (!values.base) throw new UsageError('integrate 阶段必须用 --base 传入派发基线')
  requireSha('--base', values.base)
  const head = resolveCommit(values.head, '实现分支')
  const base = resolveCommit(values.base, '派发基线')
  const checks = []
  const based = isAncestor(base, head)
  checks.push({ id: 'base', title: '实现分支基于派发基线', ok: based, problems: based ? [] : ['派发基线不在实现分支历史中'] })
  const touched = changed(base, head).filter((path) => IMPLEMENTER_READONLY.some((pattern) => pattern.test(path)))
  checks.push({ id: 'readonly', title: '实现者未修改验收测试与规格', ok: touched.length === 0, problems: touched })
  return { ok: checks.every((item) => item.ok), reqId, phase: 'integrate', head, base, checks, warnings: [], json: values.json }
}

function run() {
  let parsed
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        phase: { type: 'string' },
        main: { type: 'string' },
        head: { type: 'string', default: 'HEAD' },
        base: { type: 'string' },
        verified: { type: 'string' },
        spec: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false }
      }
    })
  } catch (error) {
    throw new UsageError(error.message)
  }
  const { values, positionals } = parsed
  if (values.help) return { help: true }
  if (!['integrate', 'uat', 'merge'].includes(values.phase)) {
    throw new UsageError('必须指定 --phase integrate、uat 或 merge')
  }
  if (positionals.length > 1) throw new UsageError('只能传入一个需求号')

  root = git('rev-parse', '--show-toplevel').replace(/\r?\n$/, '')
  if (values.phase === 'integrate') return runIntegrate(values, positionals[0])
  if (values.base) throw new UsageError('--base 仅用于 integrate 阶段')
  const reqId = positionals[0] ?? inferReqId()
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(reqId)) throw new UsageError(`需求号格式不正确：${reqId}`)

  const head = resolveCommit(values.head, '被检查的提交')
  const active = `openspec/changes/${reqId}`
  const archiveRoot = 'openspec/changes/archive/'
  const archives = nul(git('ls-tree', '-z', '--name-only', head, '--', archiveRoot)).filter((path) =>
    new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${reqId}$`).test(path.slice(archiveRoot.length))
  )
  const activeExists = listFiles(head, active).length > 0
  if (archives.length > 1) throw new UsageError(`存在多个归档目录：${archives.join('、')}`)
  if (!activeExists && archives.length === 0) throw new UsageError(`提交 ${short(head)} 中找不到需求 ${reqId}`)
  const archived = archives.length === 1

  const checks = []
  const warnings = []
  const check = (id, title, problems) => checks.push({ id, title, ok: problems.length === 0, problems })

  const phaseProblems = []
  if (values.phase === 'uat' && archived) phaseProblems.push('需求已归档，请改用 --phase merge')
  if (values.phase === 'merge' && !archived) phaseProblems.push('需求尚未归档，不能合入主干')
  if (archived && activeExists) phaseProblems.push(`归档后仍残留 ${active}/`)
  if (head === resolveCommit('HEAD', 'HEAD') && git('status', '--porcelain', '--untracked-files=no').trim()) {
    phaseProblems.push('存在未提交的改动；本检查只覆盖已提交内容，请先提交或还原')
  }

  const dir = archived ? archives[0] : active
  const delivery = readFile(head, `${dir}/delivery.md`)
  if (delivery === undefined) phaseProblems.push(`${dir}/delivery.md 尚未提交`)
  const verified = chooseSha('Verified SHA', values.verified, delivery, phaseProblems)
  const spec = chooseSha('Spec SHA', values.spec, delivery, phaseProblems)
  check('phase', '阶段与交付报告', phaseProblems)

  // 冻结标记只能证明已记录确认，不能证明确认属实。
  const frozenProblems = []
  const proposal = readFile(spec, `${active}/proposal.md`)
  if (proposal === undefined) {
    frozenProblems.push(`Spec SHA 中没有 ${active}/proposal.md`)
  } else {
    if (!/^\s*-\s+\*\*状态\*\*\s*[：:]\s*`?frozen`?\s*$/m.test(proposal)) {
      frozenProblems.push('Spec SHA 中的 proposal.md 未标记为 frozen')
    }
    const confirmed = proposal.match(/^\s*-\s+\*\*确认人\s*\/\s*确认时间\*\*[ \t]*[：:][ \t]*(.*)$/m)?.[1].trim()
    if (!confirmed || /[<>]/.test(confirmed) || !/[^\s/]+.*\/.*\d{4}-\d{2}-\d{2}/.test(confirmed)) {
      frozenProblems.push('Spec SHA 中的 proposal.md 未填写确认人与确认时间')
    }
  }
  const ownTag = proposal?.match(/^#\s+\[([^\]]+)\]/m)?.[1].trim()
  if (proposal !== undefined && !ownTag) frozenProblems.push('proposal.md 标题缺少 [需求号]，如 # [REQ-001] 名称')
  const frozen = frozenContent(spec, active)
  const capabilities = [...frozen.keys()]
    .filter((path) => /^specs\/.+\/spec\.md$/.test(path))
    .map((path) => path.slice('specs/'.length, -'/spec.md'.length))
  if (capabilities.length === 0) frozenProblems.push('Spec SHA 中没有任何规格增量')
  check('frozen', 'Spec SHA 是有效的冻结提交', frozenProblems)

  const orderProblems = []
  if (!isAncestor(spec, verified)) orderProblems.push('Verified SHA 不包含该冻结规格：规格在审验后被重新冻结，须重新审验')
  if (!isAncestor(verified, head)) orderProblems.push('Verified SHA 不在当前分支历史中')
  check('1', '审验所用代码包含当前冻结规格', orderProblems)

  const current = frozenContent(head, dir)
  const drift = [...new Set([...frozen.keys(), ...current.keys()])].filter((path) => frozen.get(path) !== current.get(path))
  check(archived ? '4' : '2', archived ? '归档后的冻结文件与 Spec SHA 一致' : '冻结规格未被改动', drift.map((path) => `${dir}/${path}`))

  if (delivery !== undefined) {
    checkMatrix(check, delivery, specScenarios(spec, active, capabilities), ownTag, head, dir)
  }

  const mutable = (base) => (path) =>
    MUTABLE.some((name) => (name.endsWith('/') ? path.startsWith(`${base}/${name}`) : path === `${base}/${name}`))
  const outside = (from, to, allowed) => changed(from, to).filter((path) => !allowed(path))

  const main = values.main && resolveCommit(values.main, '主干')
  const ownSpec = (path) => capabilities.some((name) => path === `openspec/specs/${name}/spec.md`)
  const own = (path) => path.startsWith(`${active}/`) || path.startsWith(`${dir}/`) || ownSpec(path)
  if (delivery !== undefined) {
    const allowed = archived ? own : mutable(active)
    check('report', 'Verified SHA 与审验报告一致', reportProblems({ head, dir, spec, verified, main, allowed }))
  }

  if (!archived) {
    check('3', '审验后只改动了白名单文件', outside(verified, head, mutable(active)))
  } else {
    const archiveCommit = git(
      'log', '-1', '--format=%H', '--no-renames', '--diff-filter=A', head, '--', `${dir}/proposal.md`
    ).trim()
    if (!archiveCommit) throw new UsageError(`无法定位 ${dir} 的归档提交`)
    const before = resolveCommit(`${archiveCommit}^1`, '归档前提交')

    // 归档后主干前移会在归档提交之后产生新的 Verified SHA，两段历史须分别检查。
    if (isAncestor(archiveCommit, verified)) {
      check('3', '审验后只改动了白名单文件', outside(verified, head, mutable(dir)))
      check('5', '归档提交只涉及本需求及其声明的能力', outside(before, archiveCommit, own))
      if (!values.main) warnings.push('归档后重新审验过，建议传入 --main 以检查其他长期规格是否被改动')
    } else {
      check('3', '审验后、归档前只改动了白名单文件', outside(verified, before, mutable(active)))
      check('5', '归档只涉及本需求及其声明的能力', outside(before, head, own))
    }

    for (const name of capabilities) {
      const path = `openspec/specs/${name}/spec.md`
      const text = readFile(head, path)
      if (text !== undefined && /^TBD\b/m.test(text)) warnings.push(`${path} 的 Purpose 仍是 TBD，请补全`)
      if (!changed(before, head).includes(path)) warnings.push(`${path} 没有变化，请确认规格增量已合并`)
    }
    warnings.push(`合并内容须由人确认：git diff ${short(before)} ${short(head)} -- openspec/specs/`)

    if (main) {
      const base = git('merge-base', main, head).trim()
      const foreign = changed(base, head).filter((path) => path.startsWith('openspec/') && !own(path))
      check('openspec', '相对主干未改动其他需求或能力的规格', foreign)
    }
  }

  if (main) {
    check('main', '主干未前移', isAncestor(main, verified) ? [] : [`${values.main}（${short(main)}）未包含在 Verified SHA 中，须合入主干并重新验证`])
  }

  return { ok: checks.every((item) => item.ok), reqId, phase: values.phase, head, verified, spec, checks, warnings, json: values.json }
}

const wantsJson = process.argv.includes('--json')
try {
  const result = run()
  if (result.help) {
    console.log(USAGE)
  } else if (result.json) {
    const { json, ...output } = result
    console.log(JSON.stringify(output, null, 2))
  } else {
    console.log(`需求 ${result.reqId ?? '-'}  阶段 ${result.phase}  提交 ${short(result.head)}`)
    if (result.base) console.log(`派发基线 ${short(result.base)}\n`)
    else console.log(`Verified SHA ${short(result.verified)}  Spec SHA ${short(result.spec)}\n`)
    for (const item of result.checks) {
      console.log(`${item.ok ? '[通过]' : '[失败]'} ${item.title}`)
      for (const problem of item.problems) console.log(`       - ${problem}`)
    }
    for (const warning of result.warnings) console.log(`[注意] ${warning}`)
    const failure = result.phase === 'integrate' ? '不得合并或送审' : '证据无效，相关验收项须标为“未验证”'
    console.log(`\n结论：${result.ok ? '通过' : failure}`)
  }
  process.exitCode = result.help || result.ok ? 0 : 1
} catch (error) {
  // 意外错误同样按“无法判断”处理，不能与“证据无效”混淆，更不能放行。
  const message = error instanceof UsageError ? error.message : `内部错误：${error.stack}`
  if (wantsJson) console.log(JSON.stringify({ ok: false, error: message }, null, 2))
  else console.error(`无法完成检查：${message}\n\n${USAGE}`)
  process.exitCode = 2
}
