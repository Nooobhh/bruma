// CI 的临时检出只提供代码。配置来自主仓库，BoxCI 的输入始终是精确的提交。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { promisify } from 'node:util'
import { evaluationCommand, nodeJUnit, planSteps } from '../cli/boxci.mjs'
import { checkReport } from './check-log.mjs'
import { assertionFailure, junitCases } from './junit.ts'
import { mergedHead } from './merged.ts'
import { childEnv } from './proxy.ts'
import { PROJECT_FILE } from './project.ts'

const exec = promisify(execFile)
const digest = data => createHash('sha256').update(data).digest('hex')
export class Unavailable extends Error {}
export class CheckFailure extends Error {}
export class SnapshotFailure extends Error {}
export class EvalTestRunError extends Error {}

export async function ciGit(cwd, args) {
  const env = childEnv()
  for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete env[key]
  const { stdout } = await exec('git', ['-c', 'user.name=Bruma evaluator', '-c', 'user.email=bruma@localhost', ...args],
    { cwd, env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 })
  return stdout
}

// 只给 BoxCI 执行工具所需的环境，不把模型或 GitHub 凭据传给测试。
export async function runBox(entry, cwd, args, extra) {
  const { PATH, HOME, TMPDIR, LANG, BOXCI_HOME } = childEnv(true)
  try {
    await exec(process.execPath, [entry, 'run', ...args], { cwd, env: { PATH, HOME, TMPDIR, LANG, BOXCI_HOME, ...extra },
      maxBuffer: 16 * 1024 * 1024, timeout: 2 * 3600_000 })
    return 0
  } catch (error) { return error.code }
}

export async function withSnapshot({ task, project, guard, git = ciGit }, use) {
  const root = mkdtempSync(join(tmpdir(), 'bruma-ci-')), dir = join(root, 'src')
  const local = args => git(project.path, args), run = args => git(dir, args)
  let added = false
  try {
    await guard()
    await local(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', `refs/heads/${task.branch}`, `refs/pull/${task.number}/head`])
    await guard()
    await local(['worktree', 'add', '--detach', dir, task.base])
    added = true
    const merged = await mergedHead(run, task.base, task.head)
    // 只在这个 worktree 的索引上加选定 blob。不能沿 PR 提供的软链写文件，也不 add 整个目录。
    async function snapshot(parent, files) {
      await run(['read-tree', parent])
      for (const file of files) {
        if (file.path.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git') ||
            await run(['--literal-pathspecs', 'ls-tree', '-r', parent, '--', file.path])) throw Error('评估测试路径冲突')
        const blob = join(root, 'blob')
        writeFileSync(blob, file.content)
        const sha = (await run(['hash-object', '-w', blob])).trim()
        await run(['update-index', '--add', '--cacheinfo', '100644', sha, file.path])
      }
      const tree = (await run(['write-tree'])).trim()
      const commit = (await run(['commit-tree', tree, '-p', parent, '-m', 'test: run evaluator cases'])).trim()
      const changed = (await run(['diff', '--no-renames', '--name-only', '-z', parent, commit])).split('\0').filter(Boolean)
      if (changed.length !== files.length || files.some(f => !changed.includes(f.path))) throw Error('评估快照改动范围不符')
      return commit
    }
    return await use({ dir, run, merged, snapshot })
  } finally {
    if (added) await local(['worktree', 'remove', '--force', dir])
    rmSync(root, { recursive: true, force: true })
  }
}

/** 只认这次调用独占的结果目录，不能从日志或 latest.json 推断是哪次运行。 */
export async function boxRun({ project, task, settingsPath, entry, box = runBox, guard }, tree, parent, stages, files = []) {
  await guard()
  const commit = files.length ? await tree.snapshot(parent, files) : parent
  await tree.run(['checkout', '--detach', '--force', commit])
  const dir = mkdtempSync(join(tmpdir(), 'bruma-result-'))
  try {
    await guard()
    const code = await box(entry, tree.dir,
      [...stages, '--config', join(project.path, PROJECT_FILE)], { BRUMA_RUN_DIR: dir, BRUMA_CONFIG_REVISION: project.revision,
        BRUMA_TEST_FILES: JSON.stringify(files.map(f => [f.path, digest(f.content)])) })
    if ((await tree.run(['rev-parse', 'HEAD'])).trim() !== commit) throw new SnapshotFailure(`检查期间 HEAD 变动，不能确认结果属于 ${commit.slice(0, 7)}`)
    if (code === 75) throw new Unavailable('BoxCI 机器暂不可用')
    if (code !== 0 && code !== 1) throw new SnapshotFailure('BoxCI 未完成，检查配置或归档')
    let result
    try { result = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) }
    catch { throw new SnapshotFailure('缺少本轮 BoxCI 结果') }
    const steps = planSteps(project.config.ci, stages)
    if (result.head !== commit || !result.commit || !commit.startsWith(result.commit) || result.ok !== (code === 0) ||
        JSON.stringify(result.stages) !== JSON.stringify([...new Set(stages)]) || result.steps.length !== steps.length ||
        steps.some(({ stage, index }, i) => {
          const row = result.steps[i]
          return row.stage !== stage || row.index !== index || (result.ok && (row.code !== 0 || row.status !== 'ok'))
        })) throw new SnapshotFailure('BoxCI 结果与本次检查不符')
    if (!result.ok && !result.steps.some(row => row.status === 'failed' && row.code > 0)) throw new SnapshotFailure('BoxCI 检查未正常运行')
    if (!files.length) {
      if (!result.ok) {
        const step = result.steps.find(row => row.status === 'failed' && row.code > 0)
        const report = checkReport(join(dir, 'run.log'), settingsPath, task, step)
        const error = new CheckFailure(report.message)
        error.report = report
        throw error
      }
      return true
    }
    const name = project.config.ci.evaluate.junit.replace(/^\$OUT\/(?:\.\/)?/, '')
    const matches = (result.artifacts ?? []).filter(item => item.name === name)
    // 只把执行或报告错误交给评估模型；快照、产物校验和机器故障不靠改测试解决。
    const exit = result.steps.find(s => s.code > 0)?.code ?? code
    let logTail = ''
    try { logTail = readFileSync(join(dir, 'run.log'), 'utf8').slice(-4000) } catch {}
    const failure = reason => new EvalTestRunError(`评估退出码 ${exit}：${reason.slice(0, 1600)}${logTail ? `\nrun.log 尾段：\n${logTail}` : ''}`.slice(0, 6000))
    if (matches.length > 1 || matches.length && matches[0].path !== join(dir, name)) throw Error('JUnit 产物路径不符')
    if (!matches.length || !existsSync(matches[0].path)) throw failure(`缺少本次 JUnit 产物 ${name}`)
    const xml = readFileSync(matches[0].path)
    if (digest(xml) !== matches[0].sha256 || xml.length !== matches[0].bytes) throw Error('JUnit 校验不符')
    const command = steps.at(-1).command
    const rows = await reportRows(xml.toString('utf8'), command).catch(error => {
      if (error.code === 'ENOENT') throw error
      const invalid = failure(error.message)
      if (error instanceof EvalTestRunError && error.diagnostic && exit === (error.collection ? 2 : 1) && result.steps.at(-1).code === exit) {
        invalid.diagnostic = error.diagnostic
        invalid.source = error.source
        // Node 的文件级错误只在第二个 reporter 的日志里显示导入失败原因。
        if (nodeJUnit.test(command.trim()) && !error.collection) invalid.diagnostic += '\n' + logTail
      }
      throw invalid
    })
    if (rows.some(r => r.state === 'invalid') || result.ok === rows.some(r => r.state === 'failed') ||
        result.steps.some((step, i) => step.code !== 0 && (i !== steps.length - 1 || step.code !== 1))) throw failure('评估未正常运行或报告与退出状态不符')
    if (rows.length === files.length && rows.every(row => !row.file && row.classname === 'test') &&
        result.steps.at(-1)?.command === evaluationCommand(steps.at(-1).command) &&
        steps.slice(0, -1).every((step, i) => result.steps[i]?.code === 0 && !/\$OUT\b/.test(step.command)) &&
        await nodeInputsMatch(tree, commit, steps.at(-1).command, name, files)) {
      const inputs = new Set(files.map(file => file.path))
      for (const row of rows) row.inputs = inputs
    }
    return rows
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

// Node 内置 JUnit 只有 classname="test"。只认直接运行选定文件并输出本报告的命令；
// 通配符必须在本轮 Git 树里恰好展开为这些文件，不能混入项目已有测试。
async function nodeInputsMatch(tree, commit, command, report, files) {
  const match = nodeJUnit.exec(command.trim())
  if (!match || match[2] !== report) return false
  const pattern = match[1].replace(/^\.\//, '')
  if (!pattern.includes('*')) return files.length === 1 && files[0].path === pattern
  const dir = posix.dirname(pattern), glob = posix.basename(pattern)
  if (!/^\*[\w.-]+$/.test(glob) || dir.includes('*') || dir === '.') return false
  const listing = await tree.run(['--literal-pathspecs', 'ls-tree', '--name-only', '-z', `${commit}:${dir}`])
  const paths = listing.split('\0').filter(name => !name.startsWith('.') && name.endsWith(glob.slice(1)))
  return paths.length === files.length && files.every(file => paths.some(name => `${dir}/${name}` === file.path))
}

export async function reportRows(xml, command = '') {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error('不支持带外部声明的 JUnit')
  const child = exec('/usr/bin/xmllint', ['--nonet', '--noout', '-'], { env: childEnv(true), timeout: 5000 })
  child.child.stdin.on('error', () => {}).end(xml)
  await child
  const clean = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, value) => value.replaceAll('<', '&lt;'))
  const rows = junitCases(clean)
  const invalid = /<(?:[\w.-]+:)?(?:error|skipped)\b|\berrors=["'][1-9]/.test(clean)
  // Vitest 的 classname 相对于 runner 根目录。只从确定的 cd 和 --root 还原，不能任意匹配路径后缀。
  const cd = /^\s*cd\s+([\w./-]+)\s*&&/.exec(command)?.[1]
  const root = /\s--root(?:=|\s+)([\w./-]+)(?:\s|$)/.exec(command)?.[1]
  const base = cd || root ? posix.join(cd ?? '.', root ?? '.') : '.'
  for (const row of rows) {
    if (base !== '.') {
      row.root = base
      if (!row.file && /\.[cm]?[jt]sx?$/.test(row.classname) && !posix.isAbsolute(row.classname)) {
        row.classname = posix.join(base, row.classname)
      }
      if (row.file && !posix.isAbsolute(row.file)) row.file = posix.join(base, row.file)
    }
    if (row.state === 'invalid' || row.state === 'failed' && !assertionFailure(row)) {
      const error = new EvalTestRunError(`JUnit ${invalid ? '中存在未运行的测试' : '无法确认断言失败'}：${row.name} ${row.detail}`)
      error.collection = row.state === 'invalid' && row.message === 'collection failure'
      const build = row.state === 'invalid' && row.name === 'build' && row.message === 'build failed'
      error.diagnostic = build || error.collection || !row.message ? row.detail : row.type ? `${row.type}: ${row.message}` : row.message
      error.source = row
      throw error
    }
  }
  if (invalid) throw new EvalTestRunError('JUnit 中存在未运行的测试')
  return rows
}

export function fromFile(row, file) {
  const source = posix.normalize((row.file || row.classname || '').replaceAll('\\', '/'))
  const absolute = /^(?:[A-Za-z]:)?\//.test(source)
  if (row.root && absolute) return false
  if (row.root && row.file) return source === file
  if (source === file || source === posix.join('.', file) || absolute && source.endsWith('/' + file)) return true
  if (row.file) return false
  if (source === 'test') return row.inputs?.has(file)
  const stem = file.replace(/\.[^.]+$/, '')
  const module = stem.replaceAll('/', '.')
  if (file.endsWith('.py') && source.startsWith(module + '.') && /^[A-Za-z_]\w*$/.test(source.slice(module.length + 1))) return true
  return [stem, stem.replace(/\.spec$/, ''), module].includes(source)
}

export function matchCases(cases, rows) {
  const used = new Set()
  const matchesByCase = cases.map(item => {
    const matches = rows.filter(row => row.name === item.name && fromFile(row, item.file))
    if (matches.length !== 1 || used.has(matches[0]) || matches[0].state === 'invalid') {
      const actual = rows.slice(0, 5).map(row => `${(row.file || row.classname || '?').slice(0, 180)}::${row.name.slice(0, 120)}`)
      throw new EvalTestRunError(`JUnit 用例缺失、重复、未运行或来源不符：${item.file}::${item.name}（报告实际用例：${actual.join('、') || '空'}）`)
    }
    const [row] = matches
    used.add(row)
    return { ...item, state: row.state, detail: row.detail, id: item.file + '::' + item.name }
  })
  const extra = rows.find(row => !used.has(row) && row.state !== 'passed')
  if (extra) throw new EvalTestRunError(`JUnit 有无法归属的失败：${extra.name}`)
  return matchesByCase
}
