import { readFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { boxRun, CheckFailure, ciGit, EvalTestRunError, fromFile, matchCases, SnapshotFailure, Unavailable, withSnapshot } from './ci-snapshot.mjs'
import { caseId, checkPassed, deliveryLane, evalRef, evidenceIO, history, lanePassed, reconcileCI } from './ci-evidence.mjs'
import { goMissingAddition } from './ci-go.mjs'
import { parseEvaluatorReply } from './evaluator.ts'
import { evaluationBlocks } from './evidence.ts'
import { EvaluationMergeConflict } from './merged.ts'
import { codeDiff, isDoc, parseNumstat } from './lanes.ts'
import { evaluationModel, modelJudge } from './judge.ts'

const metadata = '.bruma-evaluation.json'
const verify = reason => ({ state: 'verify', reason })
const retry = reason => ({ state: 'retry', reason })
export const refAt = async ({ task, project, git = ciGit, guard }) => {
  await guard()
  const value = (await git(project.path, ['ls-remote', '--refs', 'origin', evalRef(task)])).trim()
  if (!value) return
  const [sha, name] = value.split('\t')
  if (!/^[0-9a-f]{40}$/.test(sha) || name !== evalRef(task)) throw Error('无法核对测试原件')
  return sha
}

async function original(ctx, tree, ref) {
  const { task, project, guard, write, remote, judge } = ctx
  const { evaluate: { dir, examples } } = project.config.ci
  const { run, snapshot } = tree
  if (ref) {
    await guard()
    await run(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', evalRef(task)])
    const content = await run(['show', `${ref}:${metadata}`])
    const saved = JSON.parse(content)
    if (saved.base !== task.branch || saved.head !== (await run(['show', '-s', '--format=%P', ref])).trim()) throw Error('评估原件父提交不符')
    await run(['merge-base', '--is-ancestor', saved.head, task.head])
    const data = parseEvaluatorReply(JSON.stringify(saved.evaluation), dir, task.number)
    if (!data.cases.length || data.files.length !== saved.evaluation.files.length) throw Error('评估原件无效')
    const copy = await snapshot(saved.head, [...data.files, { path: metadata, content }])
    await run(['diff', '--quiet', ref, copy])
    return { ref, data, originalHead: saved.head }
  }
  // 已经有原件记录时不能因为引用丢失就重写测试。
  for await (const { body } of remote.comments()) if (body?.startsWith('<!-- bruma:eval -->') || body?.startsWith('<!-- bruma:dispute -->')) throw Error('评估原件丢失')
  const pr = await remote.pull()
  const paths = (await run(['ls-tree', '-r', '--name-only', '-z', tree.merged])).split('\0').filter(Boolean)
  const diff = await run(['diff', '--no-ext-diff', '--no-textconv', task.base, tree.merged, '--', '.', ':(exclude).bruma'])
  const samples = [...examples]
  const input = { goal: [pr.title, pr.body].filter(Boolean).join('\n'), description: project.config.description,
    diff: codeDiff(diff, path => isDoc(project.config.lanes, path)), paths, dir, pr: task.number,
    examples: await Promise.all(samples.map(async path => `${path}\n${(await run(['show', `${task.base}:${path}`])).slice(0, 12000)}`)) }
  const generate = async request => {
    await guard()
    const data = parseEvaluatorReply(await judge(request), dir, task.number)
    if (!data.cases.length || data.files.length !== data.cases.length) throw Error('评估没有可用测试')
    return data
  }
  let data = await generate(input), reports
  try {
    reports = await runCases(ctx, tree, data)
  } catch (error) {
    if (!(error instanceof EvalTestRunError)) throw error
    diagnostic(task.number, `自修触发：${error.message}`)
    const repair = JSON.stringify({ ...data, diagnostic: error.message })
    const fixed = await generate({ ...input, repair })
    // 只修执行问题，不允许换掉用例、改预期或把验收降为疑点。
    const orderedCases = cases => [...cases].sort((a, b) => caseId(a).localeCompare(caseId(b)))
    if (JSON.stringify(orderedCases(fixed.cases)) !== JSON.stringify(orderedCases(data.cases))) throw Error('自修改变了评估用例')
    const weakened = fixed.files.find(file => {
      const before = data.files.find(item => item.path === file.path)
      return !before || weakenedExpectation(before.content, file.content)
    })
    if (fixed.files.length !== data.files.length || weakened) {
      diagnostic(task.number, `拒绝自修：${weakened?.path ?? '测试文件数量变化'}，断言弱化`)
      throw Error('自修改弱化了可执行断言')
    }
    data = fixed
    reports = await runCases(ctx, tree, data)
  }
  if (data.cases.length && data.cases.every(item => item.kind === 'acceptance' &&
    reports.merged.find(row => row.id === caseId(item))?.state === 'passed' &&
    reports.baseline.find(row => row.id === caseId(item))?.state === 'passed')) {
    throw Error('验收测试无法区分基线与合并结果')
  }
  const record = { head: task.head, base: task.branch, baseCommit: task.base, evaluation: data }
  const commit = await snapshot(task.head, [...data.files, { path: metadata, content: JSON.stringify(record) }])
  const name = evalRef(task)
  // 只能新建这个 PR 的原件。禁止隐式推 tags、镜像、其他 pushurl 或覆盖已有测试。
  const url = (await run(['remote', 'get-url', 'origin'])).trim()
  if ((await run(['remote', 'get-url', '--push', '--all', 'origin'])).trim() !== url) throw Error('评估原件推送地址不一致')
  await write(() => run(['-c', 'remote.origin.mirror=false', 'push', '--no-follow-tags', '--recurse-submodules=no', `--force-with-lease=${name}:`, 'origin', `${commit}:${name}`]), name)
  return { ref: commit, data, originalHead: task.head, reports }
}

function assertionCalls(source) {
  const calls = [], matcher = /\b(?:pytest\.raises|assert(?:\.[A-Za-z_$][\w$]*|_[A-Za-z_$][\w$]*)?|[A-Za-z_$][\w$]*Equal|strictEqual|deepEqual|deepStrictEqual|ok|expect)\s*\(/g
  for (const match of source.matchAll(matcher)) {
    const name = match[0].slice(0, match[0].indexOf('(')).trim()
    const open = (match.index ?? 0) + match[0].lastIndexOf('(')
    let depth = 0, quote = '', escaped = false, end = -1
    for (let i = open; i < source.length; i++) {
      const char = source[i]
      if (quote) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === quote) quote = ''
        continue
      }
      if (char === '\'' || char === '"' || char === '`') { quote = char; continue }
      if (char === '(') depth++
      else if (char === ')' && --depth === 0) { end = i + 1; break }
    }
    if (end < 0) continue
    const raw = source.slice(match.index, end)
    const args = splitArguments(source.slice(open + 1, end - 1))
    if (name === 'expect') {
      const chain = /^\s*((?:\.(?:not|resolves|rejects))*)\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(source.slice(end))
      if (!chain) continue
      const start = end + chain[0].lastIndexOf('(')
      let level = 0, close = -1
      for (let i = start; i < source.length; i++) {
        if (source[i] === '(') level++
        else if (source[i] === ')' && --level === 0) { close = i + 1; break }
      }
      if (close > 0) calls.push({ name: (chain[1] + chain[2]).replaceAll('.', ''), matcher: chain[2], negated: chain[1].includes('.not'), args: [args[0], ...splitArguments(source.slice(start + 1, close - 1))], raw: source.slice(match.index, close) })
      continue
    }
    calls.push({ name, args, raw })
  }
  return calls.concat(pythonAssertions(source))
}

function pythonAssertions(source) {
  const calls = []
  for (const line of source.split(/\r?\n/)) {
    const rest = /^\s*assert\b(.*)$/.exec(line)?.[1]
    if (rest === undefined || /^\s*\(/.test(rest)) continue
    const expression = splitArguments(rest.trim())[0]
    if (!expression) continue
    const equal = /^(.+?)\s*(?:==|is)\s*(.+)$/.exec(expression)
    calls.push({ name: 'pythonAssert', args: equal ? [equal[1], equal[2]] : [expression], raw: expression })
  }
  return calls
}

function splitArguments(source) {
  const parts = []; let start = 0, depth = 0, quote = '', escaped = false
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (quote) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = ''
      continue
    }
    if (char === '\'' || char === '"' || char === '`') quote = char
    else if ('([{'.includes(char)) depth++
    else if (')]}'.includes(char)) depth--
    else if (char === ',' && depth === 0) { parts.push(source.slice(start, i).trim()); start = i + 1 }
  }
  if (source.slice(start).trim()) parts.push(source.slice(start).trim())
  return parts
}

function alwaysTrue(call) {
  const name = call.name.replace(/^assert\./, '')
  const args = call.args.map(value => value.replace(/\s+/g, ''))
  const literal = value => /^(?:true|false|null|undefined|True|False|None|\d+(?:\.\d+)?|['"`][^'"`]*['"`]|\[\]|\{\})$/.test(value)
  let known = false, result = false
  if (['ok', 'assert', 'pythonAssert'].includes(name) && args.length === 1) { known = true; result = /^(?:true|True|[1-9]\d*(?:\.\d+)?|['"`][^'"`]+['"`]|\[\]|\{\})$/.test(args[0]) }
  else if (name === 'pythonAssert' && args.length === 2) { known = true; result = args[0] === args[1] || /^(?:True|False|None|\d+(?:\.\d+)?|['"`][^'"`]*['"`])$/.test(args[0]) && args[0] === args[1] }
  else if (call.matcher === 'toBeTruthy') { known = literal(args[0]); result = /^(?:true|True|[1-9]\d*(?:\.\d+)?|['"`][^'"`]+['"`]|\[\]|\{\})$/.test(args[0]) }
  else if (call.matcher === 'toBeDefined') { known = literal(args[0]); result = !/^(?:undefined|None)$/.test(args[0]) }
  else if (call.matcher === 'toBeNull') { known = literal(args[0]); result = /^(?:null|None)$/.test(args[0]) }
  else if (call.matcher === 'toBeUndefined') { known = literal(args[0]); result = /^(?:undefined|None)$/.test(args[0]) }
  else if (call.matcher === 'toHaveLength') { known = /^['"`].*['"`]$/.test(args[0]); result = known && args[0].slice(1, -1).length === Number(args[1]) }
  else if (call.matcher === 'toContain') { known = /^['"`].*['"`]$/.test(args[0]) || args[0].startsWith('[') && args[0].endsWith(']'); result = args[0] === args[1] && /^['"`]/.test(args[0]) || args[0].startsWith('[') && args[0].endsWith(']') && args[0].slice(1, -1).split(',').map(v => v.trim()).includes(args[1]) }
  else if (['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'toBe', 'toEqual', 'toStrictEqual'].includes(call.matcher) || ['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'toBe', 'toEqual', 'toStrictEqual'].includes(name) || name.endsWith('Equal')) {
    known = args.length >= 2 && (!call.negated || literal(args[0]) && literal(args[1]))
    result = known && args[0] === args[1]
  }
  if (name === 'pythonAssert' && args.length === 2 && args[0].replace(/\s+/g, '') === args[1].replace(/\s+/g, '')) return true
  return known && (!!call.negated !== result)
}

export function weakenedExpectation(before, after) {
  const oldCalls = assertionCalls(before), newCalls = assertionCalls(after)
  const exceptional = calls => calls.filter(call => /rejects|throws|toThrow|raises/.test(call.name)).length
  const oldAlways = oldCalls.filter(alwaysTrue).length
  const equivalent = (a, b) => a.replace(/\s+/g, '') === b.replace(/\s+/g, '')
  return (oldCalls.length > 0 && newCalls.length < oldCalls.length) ||
    oldCalls.some(call => alwaysTrue(call) && !newCalls.some(next => equivalent(call.raw ?? call.args.join(','), next.raw ?? next.args.join(',')))) ||
    newCalls.filter(alwaysTrue).length > oldAlways ||
    exceptional(newCalls) < exceptional(oldCalls) || oldCalls.some(call => /rejects|raises/.test(call.name)) && !newCalls.some(call => /rejects|raises/.test(call.name))
}

function diagnostic(pr, reason) {
  const summary = String(reason).split(/[\r\n\t]/, 1)[0]
    .replace(/\b(token|secret|password|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 180)
  console.error(`[bruma eval] PR #${pr}: ${summary}`)
}

// 仅基线缺少本次新增的模块或符号才算差异；不能拿堆栈中的其他路径或普通 TypeError 作证。
async function baselineMissingAddition({ diagnostic = '', source }, files, changed, tree, base) {
  if (!source) return false
  if (files.some(file => file.path.endsWith('.go'))) return goMissingAddition({ diagnostic, source }, files, changed, tree, base)
  const collection = source.message === 'collection failure'
  const file = files.find(f => collection ? f.path.endsWith('.py') && source.name === f.path.slice(0, -3).replaceAll('/', '.') : fromFile(source, f.path))
  if (file?.path.endsWith('.py')) {
    const message = collection ? diagnostic.match(/(?:ImportError|ModuleNotFoundError):[^\n]+/g)?.at(-1) ?? '' : diagnostic
    const module = /^ModuleNotFoundError: No module named '([\w.]+)'/.exec(message)?.[1]
    const missing = /^(?:ImportError: cannot import name ['\"]?(\w+)['\"]? from ['\"]([\w.]+)|AttributeError: module ['\"]([\w.]+)['\"] has no attribute ['\"](\w+))/.exec(message)
    const name = module ?? missing?.[2] ?? missing?.[3]
    const symbol = missing?.[1] ?? missing?.[4]
    if (!name) return false
    const stem = name.replaceAll('.', '/')
    const paths = [stem + '.py', stem + '/__init__.py'].filter(path => module ? changed.get(path) === 'A' : changed.get(path) === 'M')
    if (!paths.length) return false
    if (module) return true
    return (await Promise.all(paths.map(async path => {
      const before = await tree.run(['show', `${base}:${path}`]).catch(() => '')
      return symbol ? !new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${symbol}\\b|^\\s*${symbol}\\s*=`, 'm').test(before) : before !== ''
    }))).some(Boolean)
  }
  // Vitest 的本地 ESM 导入缺失有时只报 “added is not a function”。核对导入、声明与基线。
  const symbol = /^TypeError: (?:\(intermediate value\)\.)?([a-zA-Z_$][\w$]*) is not a function$/.exec(diagnostic)?.[1]
  if (symbol && file) {
    const imports = [...file.content.matchAll(/\bimport\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)]
    let target = imports.find(m => m[1].split(',').some(entry => entry.trim().split(/\s+as\s+/).at(-1) === symbol))?.[2]
    if (!target) {
      const destructured = /\bconst\s*\{([^}]+)\}\s*=\s*await\s+import\(['"]([^'"]+)['"]\)/.exec(file.content)
      const member = /\b(?:const\s+)?([\w$]+)\s*=\s*\(await\s+import\(['"]([^'"]+)['"]\)\)\.([\w$]+)/.exec(file.content)
      const names = destructured?.[1].split(',').map(entry => entry.trim().split(/\s+as\s+/).at(-1))
      if (destructured && names?.includes(symbol)) target = destructured[2]
      else if (member && member[1] === symbol && member[3] === symbol) target = member[2]
    }
    if (!target?.startsWith('.')) return false
    const path = posix.join(posix.dirname(file.path), target)
    const candidates = /\.[cm]?[jt]sx?$/.test(path) ? [path] : ['', '.ts', '.mts', '.tsx', '.js', '.mjs', '.cts', '.cjs', '/index.ts', '/index.mts', '/index.tsx', '/index.js', '/index.mjs'].map(suffix => path + suffix)
    const resolved = candidates.find(candidate => changed.get(candidate) === 'M')
    if (!resolved) return false
    const declares = new RegExp(`^\\s*export\\s+(?:async\\s+)?(?:function|const|let|var)\\s+${symbol.replaceAll('$', '\\$')}\\b`, 'm')
    return declares.test(await tree.run(['show', `${tree.merged}:${resolved}`])) && !declares.test(await tree.run(['show', `${base}:${resolved}`]))
  }
  const module = /Cannot find (?:module|package) ['"]([^'"]+)['"]/i.exec(diagnostic)?.[1]
  const target = module ?? /requested module ['"]([^'"]+)['"] does not provide an export named/i.exec(diagnostic)?.[1]
  if (!target) return false
  if (file && target.startsWith('.')) return changed.get(posix.join(posix.dirname(file.path), target)) === 'A'
  return [...changed].some(([path, status]) => (status === 'A' || !module && status === 'M') &&
    (target === path || target.endsWith('/' + path)))
}

async function runCases(ctx, tree, data, cases = data.cases) {
  const { stage } = ctx.project.config.ci.evaluate
  const files = data.files.filter(file => cases.some(c => c.file === file.path))
  const run = async (parent, selected = files, items = cases) => matchCases(items, await boxRun(ctx, tree, parent, [stage], selected))
  const merged = await run(tree.merged)
  try { return { merged, baseline: await run(ctx.task.base) } }
  catch (error) {
    if (!(error instanceof EvalTestRunError) || !error.diagnostic) throw error
    const changes = (await tree.run(['diff', '--no-renames', '--name-status', '-z', ctx.task.base, tree.merged])).split('\0')
    const changed = new Map()
    for (let i = 0; i + 1 < changes.length; i += 2) changed.set(changes[i + 1], changes[i])
    const absent = (failure, selected) => baselineMissingAddition(failure, selected, changed, tree, ctx.task.base)
    if (!await absent(error, files)) throw error
    const baseline = []
    for (const [index, item] of cases.entries()) {
      // 多例合跑的诊断不能归给所有用例；单例直接复用本次失败。
      let failure = error
      if (cases.length > 1) {
        const file = files.find(candidate => candidate.path === item.file)
        try { baseline.push(...await run(ctx.task.base, [file], [item])); continue }
        catch (cause) {
          if (!(cause instanceof EvalTestRunError) || !await absent(cause, [file])) throw cause
          failure = cause
        }
      }
      // 候选断言失败时，缺符号不是“基线已有”的同一断言失败。
      baseline.push({ ...item, id: caseId(item), state: merged[index].state === 'passed' ? 'failed' : 'missing', detail: failure.message })
    }
    return { merged, baseline }
  }
}

async function evaluate(ctx, tree, io, saved, past) {
  const { stage } = ctx.project.config.ci.evaluate
  const { ref, data, originalHead } = saved
  const { merged, baseline } = saved.reports ?? await runCases(ctx, tree, data, past.failed)
  const results = data.cases.map(item => {
    const index = merged.findIndex(row => row.id === caseId(item))
    if (index < 0) return { ...item, id: caseId(item), code: '沿用', state: '上轮通过', baseline: '同基线' }
    const row = merged[index], before = baseline[index].state
    const blocked = evaluationBlocks(row, before)
    const ineffective = row.kind === 'acceptance' && before === 'passed' && row.state === 'passed'
    const code = blocked ? '失败' : ineffective ? '无区分' : row.state === 'failed' ? '基线已有' : '通过'
    return { ...row, baseline: before, blocked, code }
  })
  if (results.every(row => row.code === '无区分')) throw Error('验收测试无法区分基线与合并结果')
  const repeated = results.some(r => r.blocked && past.previousFailures?.includes(r.id))
  const recheck = async () => {
    if (await refAt(ctx) !== ref) throw Error('测试原件已变化')
    const latest = await history(ctx, ref, data.cases, originalHead)
    if (latest.pending) return latest.pending
    if (latest.disputed.length) return io.disputed(ref, latest.disputed)
  }
  const outcome = await recheck() ?? await io.record(ref, results, repeated, stage, past.bodies, recheck)
  if (ctx.gate && (repeated || past.waived.size) && ['manual', 'repair'].includes(outcome.state) && !outcome.decision) {
    const latest = await history(ctx, ref, data.cases, originalHead)
    return latest.pending ?? latest.done ?? outcome
  }
  return outcome
}

export async function confirmCI(ctx, ref, saved) {
  const { remote, task } = ctx
  if (!ref || !saved || await refAt(ctx) !== ref) return verify('评估原件已变化')
  ctx.evidence.statuses = await remote.statusesOf(task.head)
  const latest = await history(ctx, ref, saved.data.cases, saved.originalHead)
  if (latest.pending) return latest.pending
  if (!checkPassed(task, ctx.evidence.statuses) || latest.disputed.length || latest.done?.state !== 'success') return verify('检查或逐例证据不完整')
}

async function runCI(ctx) {
  const { task, project, evidence, settingsPath } = ctx
  const io = evidenceIO(ctx)
  const { check, evaluate: settings } = project.config.ci
  let checked = checkPassed(task, evidence.statuses)
  try {
    return await withSnapshot(ctx, async tree => {
      const pr = await ctx.remote.pull()
      const changes = parseNumstat(await tree.run(['diff', '--numstat', '--no-renames', '-z', task.base, tree.merged]))
      const route = deliveryLane(project.config.lanes, changes, project.config.lanes.confirm, pr.labels)
      // 已有原件先核实争议和人工停点。即使换头，也不启动被暂停的检查。
      const ref = settings && await refAt(ctx)
      let saved, past
      if (ref) {
        saved = await original(ctx, tree, ref)
        past = await history(ctx, ref, saved.data.cases, saved.originalHead)
        if (past.pending) return past.pending
        if (past.disputed.length) return io.disputed(ref, past.disputed)
        evidence.original = saved
        if (past.done && route.lane === 'full') return past.done
      }
      if (route.lane === 'docs') {
        if (!lanePassed(task, evidence.statuses, 'docs')) await io.lane('docs')
        return { state: 'success', reason: '仅文档，免评估' }
      }
      if (!checked) {
        await boxRun({ ...ctx, project: { ...project, settingsPath, task }, task }, tree, tree.merged, check)
        await io.check()
        checked = true
      }
      if (route.lane === 'direct') {
        if (!lanePassed(task, evidence.statuses, 'direct')) await io.lane('direct')
        return { state: 'success', reason: '小改动，普通检查通过，免评估' }
      }
      if (!settings) {
        await io.insufficient('未配置 ci.evaluate')
        return verify('普通检查已通过，未配置 ci.evaluate，没有评估证据')
      }
      if (!saved) {
        saved = await original(ctx, tree)
        past = await history(ctx, saved.ref, saved.data.cases, saved.originalHead)
        if (past.pending) return past.pending
        if (past.disputed.length) return io.disputed(saved.ref, past.disputed)
      }
      evidence.original = saved
      return evaluate(ctx, tree, io, saved, past)
    })
  } catch (error) {
    if (error.result) throw error
    if (error instanceof Unavailable) return retry(error.message)
    if (error instanceof EvaluationMergeConflict || error instanceof CheckFailure) {
      if (error instanceof CheckFailure) {
        const { message: failureMessage, summary = [], log } = error.report
        const reason = `${failureMessage}，复现：boxci run ${check.join(' ')}`
        await io.check(reason)
        await io.checkFailure({ task, check, reason, summary, log })
        return { state: 'repair', reason }
      }
      await io.check(error.message)
      return { state: 'repair', reason: error.message }
    }
    if (error instanceof SnapshotFailure) {
      diagnostic(task.number, error.message)
      return verify(error.message)
    }
    if (!checked) return retry('合并快照或评估原件未能核实')
    const summary = error instanceof Error ? error.message.replace(/[\r\n\t]+/g, ' ').slice(0, 220) : String(error).slice(0, 220)
    const reason = error instanceof ModelMissing ? '未配置评估模型' : `评估原件、模型或报告无法核实：${summary}`
    diagnostic(task.number, reason)
    await io.insufficient(reason)
    return verify(reason)
  }
}

class ModelMissing extends Error {}

function readModelFile(path, optional = false) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error()
    return data
  } catch (error) {
    if (optional && error.code === 'ENOENT') return {}
    // JSON 解析错误可能包含密钥原文。
    throw new Error(`无法读取 ${optional ? 'secrets.json' : 'executor.json'}，请检查权限和 JSON 对象格式`)
  }
}

export function standaloneJudge(settings, { settingsPath, modelEnv, envFile, send } = {}) {
  return async input => {
    const current = settingsPath ? readModelFile(settingsPath) : settings
    if (settingsPath && current.mode !== settings.mode) {
      throw new Error('运行模式已变更，请重启 Bruma.app 后再评估')
    }
    let env = modelEnv
    if (settingsPath) {
      const secrets = readModelFile(join(dirname(settingsPath), 'secrets.json'), true)
      if (Object.values(secrets).some(value => typeof value !== 'string')) throw new Error('secrets.json 格式错误，密钥必须是字符串')
      const account = current.evaluate?.[0]?.env
      const stored = Object.hasOwn(secrets, account) && secrets[account].trim() ? secrets[account] : undefined
      env = {
        [account]: stored || process.env[account] || modelEnv?.[account],
        // 新配置优先；清空时只回退到进程环境，不能复用启动时注入的旧地址。
        JEV_BASE_URL: current.modelBaseURL || process.env.JEV_BASE_URL,
      }
    }
    if (!current.evaluate?.length) throw new ModelMissing()
    let config
    try { config = evaluationModel(current, env, envFile) } catch { throw new ModelMissing() }
    return modelJudge(config, send)(input)
  }
}

/** 独立常驻实例的入口。PR 和合入提交分别占位，只有显式配置的能力才交给步骤。 */
function shipPlan(kind, ci, run, cd) {
  const steps = []
  if (kind === 'pr') {
    if (ci && !ci.check.length) return steps
    if (ci) steps.push({ name: ci.evaluate ? '检查合并结果并对照评估' : '检查合并结果', capability: 'ci', run })
    if (cd) steps.push({ name: '合并', capability: 'cd', run: cd.merge })
  } else if (kind === 'publish' && cd) {
    if (cd.version) steps.push({ name: '版本', capability: 'cd', run: cd.version })
    if (cd.publish) steps.push({ name: '发布', capability: 'cd', run: cd.publish })
    if (cd.verify) steps.push({ name: '核对', capability: 'cd', run: cd.verify })
  }
  return steps
}

export function ciShip(settings, { settingsPath, modelEnv, ...overrides } = {}, delivery) {
  const judge = overrides.judge ?? standaloneJudge(settings, { settingsPath, modelEnv })
  const ship = context => {
    const ctx = { entry: join(settings.repo, 'bin/boxci.mjs'), settingsPath, ...overrides, judge, ...context }
    const step = run => controls => {
      const input = { ...ctx, ...controls }
      input.gate = delivery?.gate(input)
      return run(input)
    }
    return shipPlan(ctx.task.kind, ctx.project.config.ci, step(runCI), ctx.project.config.cd && delivery?.steps(ctx, step))
  }
  return Object.assign(ship, { reconcileCI, ...delivery })
}
