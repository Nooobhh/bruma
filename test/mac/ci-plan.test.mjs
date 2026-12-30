import assert from 'node:assert/strict'
import test from 'node:test'
import { basename, dirname, join } from 'node:path'
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { changeProject, confirmProject } from '../../mac/cli/worker.mjs'
import { taskScheduler } from '../../mac/executor/task-scheduler.mjs'
import { setWorkerEnabled } from '../../mac/cli/worker.mjs'
import { ciShip, weakenedExpectation } from '../../mac/executor/ci-plan.mjs'
import { ciGit } from '../../mac/executor/ci-snapshot.mjs'
import { goMissingAddition } from '../../mac/executor/ci-go.mjs'
import { evaluatorStatus, REVIEW_STATUS } from '../../mac/executor/evidence.ts'
import { reconcileCI } from '../../mac/executor/ci-evidence.mjs'
import { EVALUATOR_SYSTEM, evaluatorMessage } from '../../mac/executor/evaluator.ts'
import { digest, fixture, file, item } from './ci-fixture.mjs'

const ref = 'refs/bruma/eval/1'

test('verify error 按 head、base、revision 绑定停止重跑，并提示双快照和原样保留 cases', () => {
  const task = { number: 1, head: 'a'.repeat(40), base: 'b'.repeat(40), revision: 'one' }
  const project = { config: { ci: { check: ['test'], evaluate: { stage: 'eval' } } } }
  const current = { state: 'error', description: `#1 ${digest(`${task.head}\0${task.base}\0${task.revision}`).slice(0, 24)} 模型未配置` }
  const statuses = new Map([[REVIEW_STATUS, current]])
  assert.deepEqual(reconcileCI(task, project, { statuses }), { state: 'verify', reason: '模型未配置' })
  for (const changed of [{ ...task, head: 'c'.repeat(40) }, { ...task, base: 'd'.repeat(40) }, { ...task, revision: 'two' }]) {
    assert.equal(reconcileCI(changed, project, { statuses }), undefined)
  }
  assert.match(EVALUATOR_SYSTEM, /goalRelated/)
  assert.match(EVALUATOR_SYSTEM, /base commit.*merged PR/)
  const prompt = evaluatorMessage({ description: '', goal: '', diff: '', paths: [], dir: 'tests', examples: [], pr: 1, repair: '{}' })
  assert.match(prompt, /cases array exactly/)
})
const other = { path: '.bruma/tests/pr1-other.test.mjs', content: file.content.replace("test('value'", "test('other'").replace('value, 2', 'value, 3') }
const second = { ...item, file: other.path, name: 'other', expect: '取值是 3' }
function setup(t, options = {}) {
  const f = fixture(t, options), { project, task, g } = f
  Object.assign(project, { registered: true, ci: true })
  const writes = [], comments = [], statuses = {}, runs = [], inputs = []
  const state = { reads: 0, answer: { files: [file], cases: [item], gaps: [] } }
  const request = async (route, fields) => {
    if (route === 'graphql') return { data: { r0: { defaultBranchRef: { name: task.branch, target: { oid: task.base } },
      pullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number: 1, headRefOid: task.head, updatedAt: String(comments.length) }] } } } }
    if (!fields) state.reads++
    if ((state.unavailable && route.includes('/statuses?')) || (state.commentsDown && route.includes('/comments?'))) throw Error('503')
    const url = new URL(`https://example.invalid/${route}`), path = url.pathname.slice(`/repos/${project.repo}`.length)
    if (state.commentsWriteDown && fields && path === '/issues/1/comments') throw Error('503')
    const pr = { number: 1, state: 'open', title: '取值', body: '应为 2', head: { ref: 'author', sha: task.head, repo: { full_name: task.repo } }, base: { ref: task.branch, sha: task.base } }
    if (fields) {
      writes.push([path, fields])
      if (path === '/issues/1/comments') { comments.push(fields); return {} }
      assert.equal(path, `/statuses/${task.head}`)
      assert.match(fields.context, /^bruma\/(check|review|eval\/[a-f0-9]{16})$/)
      assert.ok(fields.description.length <= 140)
      assert.match(fields.description, /^#1 [a-f0-9]{24} /)
      ;(statuses[task.head] ??= []).unshift(fields)
      if (state.afterWrite) state.afterWrite(fields)
      return {}
    }
    if (path === '') return { full_name: project.repo, default_branch: 'trunk' }
    if (path === '/branches/trunk') return { commit: { sha: task.base } }
    if (path === '/pulls') return [pr]
    if (path === '/pulls/1') return pr
    const page = Number(url.searchParams.get('page'))
    const rows = path === '/issues/1/comments' ? comments : path.endsWith('/statuses') ? statuses[path.split('/')[2]] ?? [] : null
    if (rows) return rows.slice(100 * (page - 1), 100 * page)
    throw Error(`意外请求 ${route}`)
  }
  const judge = async input => {
    inputs.push(input)
    return JSON.stringify(input.repair ? state.repaired ?? state.answer : state.answer)
  }
  const git = async (cwd, args) => {
    if (args.includes('push')) {
      assert.ok(args.includes(`--force-with-lease=${ref}:`))
      assert.match(args.at(-1), /^[a-f0-9]{40}:refs\/bruma\/eval\/1$/)
      writes.push([ref, args.at(-1)])
    }
    return ciGit(cwd, args)
  }
  const box = async (...args) => {
    const [stage] = args[2]
    runs.push([stage, ...JSON.parse(args[3].BRUMA_TEST_FILES).map(([path]) => path)])
    if (state.busy) return 75
    const code = await f.box(...args)
    state.afterBox?.(stage, args[3].BRUMA_RUN_DIR)
    return code
  }
  const make = () => taskScheduler(join(f.root, 'executor.json'), {}, { request, admit: async () => project,
    ship: ciShip({ repo: f.root }, { ...(!options.noModel && { judge, settingsPath: join(f.root, 'executor.json') }), git, entry: f.entry, box, ...options.io }) })
  const queue = make()
  const run = async (worker = queue) => worker.ship(project, task).done
  const nextHead = (value = 2) => {
    f.put('extra', task.head); f.put('value.mjs', `export const value = ${value}\n`)
    task.head = f.commit('new head'); f.publish()
  }
  const moveBase = () => {
    g('switch', '-q', 'trunk'); f.put('moved', task.base); task.base = f.commit('move base'); g('switch', '-q', 'author'); f.publish()
  }
  return { ...f, runs, inputs, state, writes, comments, statuses, queue, make, run, nextHead, moveBase }
}

test('自动、手动同一个 CI；重启核实，base 和配置变化重测，同一原件，不碰作者分支或 CD', { timeout: 60000 }, async t => {
  const f = setup(t), { g, task, queue, project, runs, writes, inputs, statuses } = f
  project.config.cd = { check: ['test'] }
  const refs = () => g('ls-remote', '--heads', 'origin')
  const before = refs()
  statuses[task.head] = [{ context: 'bruma/check', state: 'success', description: '旧版通过' }]
  assert.deepEqual(await queue.scan([project]), [])
  const first = queue.ship(project, task)
  assert.equal(first, queue.ship(project, task))
  const result = await first.done
  assert.equal(result.state, 'success', JSON.stringify(result))
  assert.equal(refs(), before); assert.equal(g('status', '--porcelain'), '')
  const sha = g('ls-remote', 'origin', ref).split('\t')[0]
  assert.equal(g('rev-parse', `${sha}^`), task.head)
  assert.deepEqual(g('diff', '--name-only', task.head, sha).split('\n').sort(), ['.bruma-evaluation.json', file.path])
  assert.deepEqual(runs, [['test'], ['eval', file.path], ['eval', file.path]])
  assert.deepEqual(writes.map(([path, row]) => row.context ?? path), ['bruma/check', ref, evaluatorStatus(item), '/issues/1/comments', 'bruma/review'])
  assert.equal(inputs.length, 1); assert.match(inputs[0].goal, /应为 2/); assert.match(inputs[0].diff, /value = 2/)
  assert.doesNotMatch(JSON.stringify(inputs), /--test-reporter|private|project.yml|never/)
  assert.equal((await f.run(f.make())).state, 'success'); assert.equal(writes.length, 5); assert.equal(runs.length, 3)
  f.moveBase(); assert.equal((await f.run()).state, 'success'); assert.equal(runs.length, 6)
  const source = readFileSync(join(project.path, '.bruma/project.yml'), 'utf8') + '\n'
  f.put('.bruma/project.yml', source); project.revision = digest(source)
  assert.equal((await f.run()).state, 'success'); assert.equal(runs.length, 9); assert.equal(inputs.length, 1)
  statuses[task.head] = statuses[task.head].filter(row => row.context !== evaluatorStatus(item))
  assert.equal((await f.run()).state, 'success'); assert.equal(runs.length, 11)
})

test('探测与对账：真实 CI 末步 off、503 恢复不重写，无变化不再读 REST，争议仍唤醒', { timeout: 60000 }, async t => {
  const f = setup(t), { queue, project, task, state, comments, writes } = f
  const toggle = enabled => setWorkerEnabled(enabled, join(f.root, 'executor.json'))
  const scan = async () => {
    assert.deepEqual(await queue.scan([project]), [])
    while (!queue.idle()) await new Promise(resolve => setImmediate(resolve))
    return queue.status().tasks[0].state
  }
  state.afterWrite = row => { if (row.context === 'bruma/review') toggle(false) }
  const first = await scan(); state.afterWrite = undefined
  await scan(); toggle(true); state.unavailable = true
  assert.equal(await scan(), 'success'); assert.match(queue.status().tasks[0].pending, /503/)
  state.unavailable = false
  assert.equal(await scan(), 'success'); assert.equal(first, 'success')
  assert.equal(queue.status().tasks[0].pending, undefined)
  const before = state.reads
  await scan(); assert.equal(state.reads, before); assert.equal(writes.length, 5); assert.equal(f.runs.length, 3)
  state.commentsDown = true
  assert.match((await f.run()).pending, /503/); state.commentsDown = false
  assert.equal((await f.run()).state, 'success'); assert.equal(writes.length, 5); assert.equal(f.runs.length, 3)
  comments.push({ body: '<!-- bruma:dispute -->\n' + JSON.stringify({ pr: `${project.repo}#1`, head: task.head,
    evalRef: ref, test: { testId: `${file.path}::value` }, evidence: '证据' }) })
  assert.equal(await scan(), 'manual'); assert.equal(writes.length, 6); assert.equal(writes.at(-1)[1].state, 'failure')
})

const broken = { ...file, content: file.content.replace('../../value.mjs', '../../missing.mjs') }

test('同一份 verify 证据跨重启不再调模型，换 head、base 或配置后恢复评估', async t => {
  const f = setup(t)
  f.state.answer = { files: [], cases: [], gaps: [] }
  assert.equal((await f.run()).state, 'verify')
  assert.equal((await f.run(f.make())).state, 'verify')
  assert.equal(f.inputs.length, 1); assert.equal(f.runs.length, 1); assert.equal(f.writes.length, 2)
  f.nextHead()
  assert.equal((await f.run()).state, 'verify'); assert.equal(f.inputs.length, 2)
  f.moveBase()
  assert.equal((await f.run()).state, 'verify'); assert.equal(f.inputs.length, 3)
  const source = readFileSync(join(f.project.path, '.bruma/project.yml'), 'utf8') + '\n'
  f.put('.bruma/project.yml', source); f.project.revision = digest(source)
  assert.equal((await f.run()).state, 'verify'); assert.equal(f.inputs.length, 4)
})

test('自修只调整 cases 顺序时接受修复结果', async t => {
  const f = setup(t)
  const another = { path: other.path, content: file.content.replace("test('value'", "test('other'") }
  const cases = [item, { ...item, file: another.path, name: 'other' }]
  f.state.answer = { files: [broken, another], cases, gaps: [] }
  f.state.repaired = { files: [file, another], cases: [...cases].reverse(), gaps: [] }
  assert.equal((await f.run()).state, 'success')
  assert.equal(f.inputs.length, 2)
  assert.match(f.inputs[1].repair, /missing\.mjs/)
})

test('新增文件缺失与修改模块新增 export 在基线算失败，候选通过才放行，断言失败不放行', async t => {
  for (const path of ['new.mjs', 'value.mjs']) {
    for (const candidatePasses of [true, false]) {
      const f = setup(t)
      f.put(path, (path === 'value.mjs' ? 'export const value = 2\n' : '') + 'export const added = 7\n')
      f.task.head = f.commit('add export')
      f.publish()
      const expected = candidatePasses ? 7 : 8
      const content = file.content.replace("{ value } from '../../value.mjs'", `{ added } from '../../${path}'`)
        .replace('value, 2', `added, ${expected}`)
      const added = { ...item, expect: `应为 ${expected}`, kind: 'suspect', goalRelated: false }
      f.state.answer = { files: [{ ...file, content }], cases: [added], gaps: [] }
      const result = await f.run()
      assert.equal(result.state, candidatePasses ? 'success' : 'repair', JSON.stringify(result))
      assert.equal(f.inputs.length, 1); assert.equal(f.runs.length, 3)
      assert.match(f.comments[0].body, candidatePasses ? /基线 failed，合并 passed/ : /基线.*合并 failed（失败）/)
    }
  }
})

test('错误 import 只自修一轮，合并和基线都跑通才保存修好的原件', async t => {
  const f = setup(t), { state, inputs, writes, g } = f
  state.answer.files = [broken]
  state.repaired = { ...state.answer, files: [file] }
  const pushes = []
  state.afterBox = () => pushes.push(writes.some(([path]) => path === ref))
  assert.equal((await f.run()).state, 'success')
  assert.equal(inputs.length, 2)
  const { repair, ...initial } = inputs[1]
  assert.deepEqual(initial, inputs[0])
  assert.deepEqual(JSON.parse(repair).files, [broken])
  assert.match(repair, /JUnit.*(?:test failed|ERR_TEST_FAILURE)/)
  assert.deepEqual(pushes, [false, false, false, false])
  assert.deepEqual(writes.map(([path, row]) => row.context ?? path), ['bruma/check', ref, evaluatorStatus(item), '/issues/1/comments', 'bruma/review'])
  const sha = g('ls-remote', 'origin', ref).split('\t')[0]
  assert.equal(g('show', `${sha}:${file.path}`), file.content.trim())
})

test('自修拒绝自定义和 expect 恒真断言、删除异常断言，且不推原件', async t => {
  const originals = [
    file.content.replace('../../value.mjs', '../../missing.mjs').replace('assert.equal(value, 2)', 'pr6Equal(value, value)'),
    file.content.replace('../../value.mjs', '../../missing.mjs').replace('assert.equal(value, 2)', 'expect(value).toBe(value)'),
    file.content.replace('../../value.mjs', '../../missing.mjs').replace('assert.equal(value, 2)', 'assert.ok(true)'),
  ]
  for (const content of originals) {
    const f = setup(t)
    f.state.answer.files = [broken]
    f.state.repaired = { files: [{ ...file, content }], cases: [item], gaps: [] }
    assert.equal((await f.run()).state, 'verify')
    assert.equal(f.g('ls-remote', 'origin', ref), '')
  }
  const f = setup(t)
  const rejecting = { ...file, content: `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { value } from '../../missing.mjs'\ntest('value', async () => assert.rejects(() => value(), /failure/))\n` }
  f.state.answer.files = [rejecting]
  f.state.repaired = { files: [{ ...file, content: file.content.replace('assert.equal(value, 2)', 'assert.ok(value)') }], cases: [item], gaps: [] }
  assert.equal((await f.run()).state, 'verify')
  assert.equal(f.g('ls-remote', 'origin', ref), '')
})

test('合法自修可补参数、改变量并新增真实断言，之后正常推送原件', async t => {
  const f = setup(t)
  f.state.answer.files = [broken]
  const before = `import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { value } from '../../missing.mjs'\nconst fn = (...args) => args.length === 3 ? Promise.reject(new Error('failure')) : Promise.resolve()\ntest('value', async () => { assert.equal(value, 2); await assert.rejects(() => fn({}, '.'), /failure/) })\n`
  const content = before.replace('../../missing.mjs', '../../value.mjs')
    .replace('fn({}, \'.\')', "fn({}, '.', { settingsPath: 'test' })")
    .replace('assert.equal(value, 2)', 'assert.equal(value, 2); assert.ok(value > 0)')
  f.state.answer.files = [{ ...file, content: before }]
  f.state.repaired = { files: [{ ...file, content }], cases: [item], gaps: [] }
  assert.equal((await f.run()).state, 'success')
  assert.notEqual(f.g('ls-remote', 'origin', ref), '')
})

test('自修不能把断言改成恒真或删除可执行预期', async t => {
  for (const content of [
    file.content.replace('../../value.mjs', '../../missing.mjs').replace('assert.equal(value, 2)', 'assert.equal(value, value)'),
    file.content.replace('../../value.mjs', '../../missing.mjs').replace('assert.equal(value, 2)', 'assert.ok(true)'),
    file.content.replace('../../value.mjs', '../../missing.mjs').replace("test('value', () => assert.equal(value, 2))", "test('value', () => {})"),
  ]) {
    const f = setup(t)
    f.state.answer.files = [broken]
    f.state.repaired = { files: [{ ...file, content }], cases: [item], gaps: [] }
    assert.equal((await f.run()).state, 'verify')
    assert.equal(f.g('ls-remote', 'origin', ref), '')
  }
})

test('自修后仍无法执行、没有用例或改了预期：停在 verify，不发布坏原件', { timeout: 15000 }, async t => {
  for (const repaired of [undefined, { files: [], cases: [], gaps: [] },
    { files: [file], cases: [{ ...item, expect: '任意值' }], gaps: [] }]) {
    const f = setup(t)
    f.state.answer.files = [broken]
    f.state.repaired = repaired
    assert.equal((await f.run()).state, 'verify')
    assert.equal(f.inputs.length, 2)
    assert.equal(f.g('ls-remote', 'origin', ref), '')
    assert.deepEqual(f.writes.map(([, row]) => [row.context, row.state]), [['bruma/check', 'success'], ['bruma/review', 'error']])
  }
})

test('基线执行出错也从合并快照重新跑；评估阶段 75 不自修', async t => {
  const f = setup(t)
  f.state.answer.files = [{ ...file, content: file.content.replace("test('value'", "if (value === 1) await import('./missing.mjs')\ntest('value'") }]
  f.state.repaired = { ...f.state.answer, files: [file] }
  assert.equal((await f.run()).state, 'success')
  assert.equal(f.inputs.length, 2); assert.equal(f.runs.length, 5)
  assert.match(f.inputs[1].repair, /missing\.mjs/)
  const busy = setup(t)
  busy.state.afterBox = () => { busy.state.busy = true }
  assert.equal((await busy.run()).state, 'retry')
  assert.equal(busy.inputs.length, 1); assert.equal(busy.writes.length, 1)
})

test('已有原件复测时缺报告：不调模型、不重写原件', async t => {
  const f = setup(t)
  assert.equal((await f.run()).state, 'success')
  const before = f.g('ls-remote', 'origin', ref)
  f.inputs.length = f.writes.length = 0
  f.nextHead()
  f.project.config.ci.evaluate.junit = '$OUT/missing.xml'
  assert.equal((await f.run(f.make())).state, 'verify')
  assert.equal(f.inputs.length, 0); assert.equal(f.g('ls-remote', 'origin', ref), before)
  assert.deepEqual(f.writes.map(([path, row]) => row.context ?? path), ['bruma/check', 'bruma/review'])
  assert.equal(f.writes.at(-1)[1].state, 'error')
})

test('第一次失败等作者，换头只重跑失败的同一份文件，再失败转人工，重启和再换头也不放行', { timeout: 60000 }, async t => {
  const f = setup(t)
  f.state.answer = { files: [file, other], cases: [item, second], gaps: [] }
  assert.equal((await f.run()).state, 'repair')
  assert.equal(f.inputs.length, 1)
  assert.match(f.comments[0].body, /场景：取值.*取值是 3.*断言/)
  assert.match(f.comments[0].body, /git fetch origin refs\/bruma\/eval\/1/)
  assert.equal((await f.run(f.make())).state, 'repair'); assert.equal(f.runs.length, 3)
  f.nextHead(); assert.equal((await f.run(f.make())).state, 'manual')
  assert.deepEqual(f.runs.slice(3), [['test'], ['eval', other.path], ['eval', other.path]])
  const restarted = await f.run()
  assert.equal(restarted.state, 'manual'); assert.equal(f.inputs.length, 1)
  f.nextHead(3); assert.equal((await f.run(f.make())).state, 'manual')
  assert.equal(f.comments.length, 2); assert.equal(f.inputs.length, 1)
})

test('换头修好复测通过；另一轮出现逐项争议后即使内存成功也停下，分页恢复不自动裁决', { timeout: 18000 }, async t => {
  const f = setup(t)
  f.state.answer = { files: [other], cases: [second], gaps: [] }
  const head = f.task.head
  assert.equal((await f.run()).state, 'repair')
  f.nextHead(3); assert.equal((await f.run()).state, 'success')
  const dispute = testId => ({ body: '<!-- bruma:dispute -->\n' + JSON.stringify({ pr: `${f.project.repo}#1`, head, evalRef: ref, test: { testId }, evidence: '原始证据' }) })
  f.comments.push(...Array(100).fill(dispute('other')))
  assert.equal((await f.run()).state, 'success')
  f.comments.push(dispute(`${other.path}::other`))
  const pending = await f.run()
  assert.equal(pending.state, 'manual'); assert.match(pending.reason, /pr1-other/)
  const n = f.writes.length
  assert.equal((await f.run(f.make())).state, 'manual'); assert.equal(f.writes.length, n)
  assert.equal(f.runs.length, 6); assert.equal(f.inputs.length, 1)
})

test('缺模型、无效回复、缺报告和机器不可用不放行；75 下轮可重试', { timeout: 18000 }, async t => {
  const missing = setup(t, { noModel: true })
  assert.equal((await missing.run()).state, 'verify'); assert.equal(missing.writes.at(-1)[1].state, 'error'); assert.match(missing.writes.at(-1)[1].description, /未配置评估模型/)
  const f = setup(t); f.state.busy = true
  assert.equal((await f.run()).state, 'retry'); assert.equal(f.writes.length, 0)
  f.state.busy = false; f.state.answer = { files: [], cases: [], gaps: [] }
  assert.equal((await f.run()).state, 'verify'); assert.equal(f.comments.length, 0)
  f.state.answer = { files: [file], cases: [item], gaps: [] }
  f.project.config.ci.evaluate.junit = '$OUT/missing.xml'
  assert.equal((await f.run()).state, 'verify'); assert.equal(f.comments.length, 0)
  assert.ok(!f.writes.some(([, v]) => v.context === 'bruma/review' && v.state === 'success'))
})

test('base 在最后一遍运行中变化不留旧通过；CD-only 和手动发布无动作', { timeout: 10000 }, async t => {
  const f = setup(t)
  f.state.afterBox = () => { if (f.runs.length === 3) f.task.base = 'c'.repeat(40) }
  assert.equal((await f.run()).state, 'cancelled')
  assert.deepEqual(f.writes.map(([path, fields]) => fields.context ?? path), ['bruma/check'])
  const idle = setup(t); idle.project.config = { cd: { check: [], publish: 'never' } }
  assert.equal((await idle.run()).state, 'paused')
  assert.deepEqual(idle.runs, []); assert.deepEqual(idle.writes, [])
  assert.deepEqual(ciShip({ repo: idle.root })({ task: { kind: 'publish' }, project: idle.project }), [])
})

test('显式重试用 GitHub pending 状态打破同头普通检查失败，并复用既有评估原件', { timeout: 15000 }, async t => {
  const f = setup(t)
  const task = { ...f.task, revision: f.project.revision }
  const marker = `#1 ${digest(`${task.head}\0${task.base}\0${task.revision}`).slice(0, 24)} `
  f.statuses[f.task.head] = [{ context: 'bruma/check', state: 'failure', description: `${marker}检查失败` }]
  assert.equal(reconcileCI(task, f.project, { statuses: new Map([['bruma/check', { state: 'failure', description: `${marker}检查失败` }]]) })?.state, 'repair')
  setWorkerEnabled(true, join(f.root, 'executor.json'))
  const retried = await f.queue.retryPull(f.project, 1).done
  assert.equal(retried.state, 'success', retried.reason)
  assert.ok(f.writes.some(([, fields]) => fields.context === 'bruma/check' && fields.state === 'pending' && /手动重试/.test(fields.description)))
  assert.equal(f.writes.filter(([path]) => path === ref).length, 1)
})

test('首次普通检查失败立即标为可重试，完成 retry 后清除标记', { timeout: 15000 }, async t => {
  const f = setup(t)
  f.state.afterBox = () => { if (!f.writes.some(([, row]) => row.context === 'bruma/check')) f.state.busy = true }
  const first = await f.run()
  assert.equal(first.state, 'retry')
  f.state.busy = false
  f.state.afterBox = undefined
  const task = { ...f.task, revision: f.project.revision }
  assert.equal((await f.queue.ship(f.project, task).done).state, 'success')
  assert.equal(f.queue.status().tasks[0].retryable, false)
})

test('不可重试任务 retry 不覆盖 manual、success 或评估打回状态', { timeout: 15000 }, async t => {
  for (const [state, decision] of [['manual', { id: 'decision-1' }], ['success', undefined], ['repair', undefined]]) {
    const f = setup(t), queue = f.make({ ship: () => [step('处理', () => {}, 'ci')] })
    const handle = queue.ship(f.project, f.task)
    await handle.done
    const stored = queue.status().tasks[0]
    stored.state = state; stored.reason = state === 'repair' ? '评估未过' : state
    stored.retryable = false
    if (decision) stored.decision = decision
    await assert.rejects(() => queue.retryPull(f.project, 1).done, /不可重试|正在执行/)
    assert.equal(stored.state, state); assert.deepEqual(stored.decision, decision)
  }
})

test('冲突只报检查失败，基线和合并都通过的验收不能放行', { timeout: 10000 }, async t => {
  const f = setup(t, { conflict: true })
  assert.equal((await f.run()).state, 'repair'); assert.equal(f.writes.length, 1); assert.equal(f.inputs.length, 0)
  assert.match(f.writes[0][1].description, /冲突/)
  const ineffective = setup(t)
  ineffective.state.answer.files = [{ ...file, content: file.content.replace('value, 2', '2, 2') }]
  assert.equal((await ineffective.run()).state, 'verify')
})


test('写逐例状态时到达的争议不写通过；换头后不再启动任何检查', { timeout: 12000 }, async t => {
  const f = setup(t)
  f.state.afterWrite = fields => {
    if (fields.context === evaluatorStatus(item)) f.comments.push({ body: '<!-- bruma:dispute -->\n' + JSON.stringify({
      pr: 'example/sample#1', head: f.task.head, evalRef: ref, test: { testId: `${file.path}::value` }, evidence: '场景争议',
    }) })
  }
  assert.equal((await f.run()).state, 'manual')
  assert.ok(!f.writes.some(([, v]) => v.context === 'bruma/review' && v.state === 'success'))
  f.nextHead(); assert.equal((await f.run(f.make())).state, 'manual'); assert.equal(f.runs.length, 3)
})

test('作者修复时 base 同时前移：不复用已过用例，失败次数不被重置', { timeout: 14000 }, async t => {
  const f = setup(t)
  f.state.answer = { files: [file, other], cases: [item, second], gaps: [] }
  assert.equal((await f.run()).state, 'repair')
  f.nextHead(); f.moveBase()
  const next = await f.run(f.make())
  assert.deepEqual(f.runs.slice(3), [['test'], ['eval', file.path, other.path], ['eval', file.path, other.path]])
  assert.equal(next.state, 'manual'); assert.equal(f.inputs.length, 1)
})

test('原件丢失不让模型改写；普通检查失败与装依赖失败有不同说明', { timeout: 15000 }, async t => {
  const f = setup(t)
  assert.equal((await f.run()).state, 'success')
  f.g('--git-dir', join(f.root, 'origin.git'), 'update-ref', '-d', ref)
  assert.equal((await f.run()).state, 'verify'); assert.equal(f.inputs.length, 1)
  for (const [log, reason] of [['not ok 1 demo', '测试失败'], ['npm ERR! unavailable', '检查未跑通']]) {
    const x = setup(t), source = JSON.parse(readFileSync(join(x.project.path, '.bruma/project.yml')))
    source.ci.stages.test = [`printf '${log}\\n'; exit 1`]
    x.project.config.ci.stages.test = source.ci.stages.test
    x.project.revision = digest(JSON.stringify(source)); x.put('.bruma/project.yml', JSON.stringify(source))
    const result = await x.run()
    assert.equal(result.state, 'repair'); assert.ok(result.reason.includes(reason), result.reason)
    assert.equal(x.inputs.length, 0); assert.equal(x.comments.length, 1)
    assert.ok(x.comments[0].body.includes(log))
  }
})

function failingCheck(f) {
  const source = JSON.parse(readFileSync(join(f.project.path, '.bruma/project.yml')))
  source.ci.stages.test = f.project.config.ci.stages.test = ['exit 7']
  f.project.revision = digest(JSON.stringify(source))
  f.put('.bruma/project.yml', JSON.stringify(source))
}

test('普通检查保留完整日志，只发布脱敏摘要；同轮丢状态不重复评论，换头可生成评估原件', async t => {
  const f = setup(t), { task, project, comments, statuses } = f
  failingCheck(f)
  const logs = join(f.root, 'check-logs')
  const output = Buffer.from([`\x1b[31mnot ok 1 demo\x1b[0m`, '  token=private-value',
    '  /Users/example/private-file ``` <!-- bruma:eval -->', '  Authorization: Bearer private-key',
    '--- FAIL: TestValue (0.01s)', '  /home/example/key: password=private-pass',
    'not ok 2 api_key=private-key', 'not ok 3 ghp_exampleSecret', 'not ok 4 another failure',
    'not ok 5 \x01bad\u202econtrol', 'not ok 6 /Users/example/private-test',
    '[INFO] noise\n'.repeat(500), '::boxci:: end test 1 7 0\n'].join('\n'))
  let temp
  f.state.afterBox = (_, dir) => { temp = dir; writeFileSync(join(dir, 'run.log'), output) }
  const failed = await f.run()
  assert.equal(failed.state, 'repair', JSON.stringify(failed))
  assert.ok(!existsSync(temp))
  const [name] = readdirSync(logs)
  assert.ok(name.includes(task.head.slice(0, 8)))
  assert.deepEqual(readFileSync(join(logs, name)), output)
  assert.equal(statSync(join(logs, name)).mode & 0o777, 0o600)
  const body = comments[0].body
  assert.match(body, /^<!-- bruma:check -->\n/)
  assert.ok(body.includes(`check-logs/${name}`))
  assert.match(body, /not ok 1 demo/); assert.match(body, /TestValue/)
  assert.match(body, /退出码 7/); assert.match(body, /boxci run test/)
  assert.doesNotMatch(body, /private|Users|\/home|token=|ghp_|runner|bad|noise|bruma:eval|[\x00-\x09\x1b\u202e]/)
  assert.ok(!body.includes(f.root))
  const [status] = statuses[task.head]
  assert.equal(status.context, 'bruma/check'); assert.equal(status.state, 'failure')
  const evidence = { statuses: new Map([[status.context, status]]) }
  const current = { ...task, revision: project.revision }
  assert.equal(reconcileCI(current, project, evidence).state, 'repair')
  assert.equal(reconcileCI({ ...current, revision: 'changed' }, project, evidence), undefined)
  statuses[task.head] = []
  assert.equal((await f.run(f.make())).state, 'repair'); assert.equal(comments.length, 1)
  f.moveBase()
  assert.equal((await f.run()).state, 'repair'); assert.equal(comments.length, 2)
  f.state.afterBox = undefined
  f.nextHead()
  const source = JSON.parse(readFileSync(join(project.path, '.bruma/project.yml')))
  source.ci.stages.test = project.config.ci.stages.test = ['true']
  project.revision = digest(JSON.stringify(source)); f.put('.bruma/project.yml', JSON.stringify(source))
  assert.equal((await f.run()).state, 'success'); assert.match(comments.at(-1).body, /^<!-- bruma:eval -->/)
  assert.equal(readdirSync(logs).length, 3)
})

test('检查失败评论写入失败时不留下 failure 状态；恢复后先评论再写状态', async t => {
  const f = setup(t), { state, writes, comments } = f
  failingCheck(f)
  state.commentsWriteDown = true
  const first = await f.run()
  assert.equal(first.state, 'verify')
  assert.deepEqual(writes, [])
  state.commentsWriteDown = false
  const second = await f.run(f.make())
  assert.equal(second.state, 'repair')
  assert.equal(comments.length, 1)
  assert.deepEqual(writes.map(([, row]) => row.context ?? '/issues/1/comments'), ['/issues/1/comments', 'bruma/check'])
})

// 真实本地配置确认只写临时 executor.json；BoxCI 只执行临时 Git worktree 里的测试。
async function approve(f, dir, commands, env) {
  const path = realpathSync(f.project.path), settingsPath = join(f.root, 'executor.json')
  const settings = { projectsRoot: f.root, owners: ['example'] }, config = '.bruma/project.yml'
  const original = process.env
  process.env = { ...original, HOME: f.root, XDG_CONFIG_HOME: f.root, GIT_CONFIG_GLOBAL: join(f.root, '.gitconfig'), GIT_ALLOW_PROTOCOL: 'file' }
  try {
    rmSync(join(path, config))
    f.g('remote', 'set-url', 'origin', 'https://github.com/example/sample.git')
    const gh = async route => route === 'user' ? 'Example' : JSON.stringify({ owner: 'example', push: true })
    const draft = await changeProject(settings, 'register', path, { gh, settingsPath, integration: 'ci', description: '示例', draft: true })
    assert.equal(draft.configState, 'draft')
    const source = `description: 示例\nintegration: ci\nlanes: {critical: [value.mjs]}\nci:\n  local: [test, eval]\n  env:\n${Object.entries(env).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`).join('\n')}\n  stages:\n    test: [test -f base]\n    eval:\n${commands.map(command => `      - ${JSON.stringify(command)}`).join('\n')}\n  check: [test]\n  evaluate: {stage: eval, dir: ${dir}, junit: eval.xml}\n`
    f.put(config, source)
    const confirmed = await confirmProject(settings, path, { gh, settingsPath, repo: f.project.repo, revision: digest(source) })
    assert.equal(confirmed.runnable, true)
    const admission = (await import('../../mac/executor/local-projects.mjs')).admission
    Object.assign(f.project, await admission(settings, path, settingsPath), { registered: true, ci: true })
    f.put(config, source + '\n')
    await assert.rejects(admission(settings, path, settingsPath), /确认/)
    f.put(config, source)
  } finally {
    f.g('remote', 'set-url', 'origin', join(f.root, 'origin.git'))
    process.env = original
  }
}

async function compare(f, path, name, content) {
  f.state.answer = { files: [{ path, content }], cases: [{ ...item, file: path, name }], gaps: [] }
  const result = await f.run()
  assert.equal(result.state, 'success', JSON.stringify(result))
  assert.equal(f.inputs.length, 1)
  assert.deepEqual(f.runs, [['test'], ['eval', path], ['eval', path]])
  assert.match(f.comments[0].body, /基线 failed，合并 passed/)
}

function vitestModules(root) {
  const entry = 'vitest/vitest.mjs'
  const hasVitest = dir => statSync(join(dir, entry), { throwIfNoEntry: false })?.isFile()
  const local = join(root, 'node_modules')
  if (hasVitest(local)) return local
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete env[key]
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, env, encoding: 'utf8' })
  const common = git.status === 0 ? git.stdout.trim() : ''
  if (basename(common) === '.git') {
    const main = join(dirname(common), 'node_modules')
    if (hasVitest(main)) return main
  }
  throw new Error(`找不到 node_modules/${entry}，请在当前检出或主仓运行 npm ci`)
}

test('Vitest 依赖：worktree 缺入口时回退到主仓，本地完整时优先，两处都缺时报错', t => {
  const { root, project, g } = fixture(t)
  const checkout = join(root, 'checkout')
  g('worktree', 'add', '-q', '--detach', checkout)
  const main = join(realpathSync(project.path), 'node_modules'), local = join(checkout, 'node_modules')
  mkdirSync(join(main, 'vitest'), { recursive: true })
  writeFileSync(join(main, 'vitest/vitest.mjs'), '')
  assert.equal(vitestModules(checkout), main)
  const original = process.env, other = join(root, 'origin.git')
  try {
    process.env = { ...original, GIT_DIR: other, GIT_COMMON_DIR: other }
    assert.equal(vitestModules(checkout), main)
  } finally {
    process.env = original
  }
  mkdirSync(join(local, 'vitest'), { recursive: true })
  assert.equal(vitestModules(checkout), main)
  writeFileSync(join(local, 'vitest/vitest.mjs'), '')
  assert.equal(vitestModules(checkout), local)
  for (const dir of [main, local]) rmSync(join(dir, 'vitest/vitest.mjs'))
  assert.throws(() => vitestModules(checkout), /vitest\/vitest\.mjs.*npm ci/)
})

for (const web of [false, true]) test(`真实 Vitest：骨架、确认、双快照（${web ? 'web 子目录新增导出' : '根目录'}）`, async t => {
  const f = setup(t), dir = web ? 'web/.bruma/tests' : '.bruma/tests'
  const modules = vitestModules(fileURLToPath(new URL('../../', import.meta.url)))
  if (web) {
    f.put('value.mjs', 'export const value = 2\nexport function added() { return value }\n')
    f.task.head = f.commit('add export'); f.publish()
  }
  await approve(f, dir, [`ln -s "$MODULES" node_modules`, `${web ? 'cd web && ' : ''}node "$MODULES/vitest/vitest.mjs" run --reporter=junit --outputFile="$OUT/eval.xml" .bruma/tests`], { MODULES: modules })
  await compare(f, `${dir}/pr1_demo.test.js`, web ? 'group > value' : 'value', `import {test, describe, expect} from 'vitest'
import {${web ? 'added' : 'value'}} from '${web ? '../' : ''}../../value.mjs'
${web ? "describe('group', () => test('value', () => expect(added()).toBe(2)))" : "test('value', () => expect(value).toBe(2))"}\n`)
})

const pytestPython = spawnSync('python3', ['-IB', '-c', 'import pytest, sys; print(sys.executable)'], { encoding: 'utf8' })
if (pytestPython.status === 0) for (const hidden of [false, true]) test(`真实 pytest：骨架、确认、双快照（${hidden ? '隐藏目录新增导出' : '普通目录'}）`, async t => {
  const f = setup(t), dir = hidden ? '.bruma/tests' : 'tests/eval'
  f.g('switch', '-q', 'trunk'); f.put('value.py', 'value = 1\n'); f.task.base = f.commit('python base')
  f.g('switch', '-q', 'author'); f.g('merge', '-q', '--no-edit', 'trunk')
  f.put('value.py', 'value = 2\ndef added(): return value\n'); f.task.head = f.commit('python head'); f.publish()
  await approve(f, dir, [`"$PYTHON" -B -m pytest -q --junitxml="$OUT/eval.xml" ${dir}`], {
    PYTHON: pytestPython.stdout.trim(), PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1', PYTHONNOUSERSITE: '1',
  })
  await compare(f, `${dir}/test_pr1_demo.py`, 'test_value', hidden ? 'from value import added\ndef test_value(): assert added() == 2\n'
    : 'import pytest, value\ndef test_value():\n    with pytest.raises(ValueError):\n        if value.value == 2: raise ValueError()\n')
})


test('JUnit 名称不匹配时自修输入包含实际来源与名称', async t => {
  const f = setup(t)
  f.state.answer.files = [{ ...file, content: file.content.replace("test('value'", "test('different'") }]
  f.state.repaired = { ...f.state.answer, files: [file] }
  assert.equal((await f.run()).state, 'success')
  assert.match(JSON.parse(f.inputs[1].repair).diagnostic, /报告实际用例：test::different/)
})

test('Go 双快照：目录级 build 错误保留原文，只认评估文件引用的新增声明', async t => {
  const f = setup(t), path = 'backend/eval/pr1_test.go'
  mkdirSync(join(f.project.path, 'backend/api'), { recursive: true })
  f.g('switch', '-q', 'trunk')
  f.put('backend/go.mod', 'module example.org/app\n')
  f.put('backend/api/api.go', 'package api\n')
  f.task.base = f.commit('Go base')
  f.g('switch', '-q', 'author'); f.g('merge', '-q', '--no-edit', 'trunk')
  f.put('backend/api/api.go', 'package api\nfunc Added() int { return 1 }\n')
  f.task.head = f.commit('add Go function'); f.publish()
  await approve(f, 'backend/eval', [`if grep -q Added backend/api/api.go; then
    printf '%s' '<testsuite><testcase classname="${path}" name="TestValue"/></testsuite>' > "$OUT/eval.xml"
  else
    printf '%s' '<testsuite><testcase classname="backend/eval" name="build"><error message="build failed"># example.org/app/eval_test
eval/pr1_test.go:3:27: undefined: a.Added</error></testcase></testsuite>' > "$OUT/eval.xml"
    exit 1
  fi`], { LANG: 'C' })
  await compare(f, path, 'TestValue', 'package eval_test\nimport a "example.org/app/api"\nfunc TestValue() { _ = a.Added() }\n')
})

test('Go 基线对照包、接收类型、整包旧声明和每条编译错误', async t => {
  const f = fixture(t)
  f.put('go.mod', 'module example.org/app\n')
  for (const dir of ['api', 'fresh']) mkdirSync(join(f.project.path, dir))
  f.put('api/old.go', 'package api\nfunc Existing() {}\n')
  f.put('api/api.go', 'package api\ntype Config struct{}\n')
  const base = f.commit('Go baseline')
  f.put('api/api.go', `package api
// func Comment() {}
type Config struct { Enabled bool }
func (*Config) Run() {}
func Added() {}
func Existing() {}
`)
  f.put('fresh/new.go', 'package fresh\nconst Value = 1\n')
  f.g('rm', '-q', 'api/old.go')
  const tree = { merged: f.commit('new package and symbols'), run: args => ciGit(f.project.path, args) }
  const changed = new Map([['api/api.go', 'M'], ['api/old.go', 'D'], ['fresh/new.go', 'A']])
  const source = { name: 'build', classname: 'eval', message: 'build failed', state: 'invalid' }
  const files = [{ path: 'eval/pr1_test.go', content: 'package eval_test\nimport (\n "example.org/app/api"\n "example.org/app/fresh"\n)\n' }]
  const check = diagnostic => goMissingAddition({ diagnostic, source }, files, changed, tree, base)
  const at = 'eval/pr1_test.go:7:9: '
  for (const msg of ['undefined: api.Added', 'v.Run undefined (type *api.Config has no field or method Run)',
    'unknown field Enabled in struct literal of type api.Config', 'cannot find package "example.org/app/fresh"',
    'no required module provides package example.org/app/fresh; to add it:\n\tgo get example.org/app/fresh']) {
    assert.equal(await check(at + msg), true, msg)
  }
  for (const msg of ['undefined: api.Existing', 'undefined: api.Comment', 'undefined: fresh.Added', 'undefined: other.Added',
    'unknown field Enabled in struct literal of type api.Other', 'v.Run undefined (type api.Other has no field or method Run)',
    'cannot find package "example.org/app/api"', 'cannot find package "other.org/app/fresh"', 'syntax error',
    'undefined: api.Added\n' + at + 'undefined: typo']) assert.equal(await check(at + msg), false, msg)
  assert.equal(await check('api/other.go:9: undefined: api.Added'), false)
})

test('基线已有 Python package symbol 时不能误判为新加能力', async t => {
  const f = setup(t)
  f.g('switch', '-q', 'trunk')
  mkdirSync(join(f.project.path, '.bruma/tests'), { recursive: true })
  mkdirSync(join(f.project.path, 'pkg'), { recursive: true })
  f.put('pkg/__init__.py', 'def added(): return 1\n')
  f.task.base = f.commit('existing package export')
  f.g('switch', '-q', 'author')
  f.g('merge', '-q', '--no-edit', 'trunk')
  f.put('pkg/__init__.py', 'def added(): return 1\ndef changed(): return 2\n')
  f.put('.bruma/tests/test_pr1_added.py', 'from pkg import added\ndef test_added():\n    assert added() == 2\n')
  f.task.head = f.commit('change package')
  f.publish()
  const candidate = { ...item, file: '.bruma/tests/test_pr1_added.py', name: 'test_added' }
  f.state.answer = { files: [{ path: candidate.file, content: 'from pkg import added\ndef test_added():\n    assert added() == 2\n' }], cases: [candidate], gaps: [] }
  assert.notEqual((await f.run()).state, 'success')
})

test('无后缀 TS import 可解析到改动模块，动态 import 必须绑定对应符号', async t => {
  const f = setup(t)
  mkdirSync(join(f.project.path, 'src'), { recursive: true })
  f.put('src/util.ts', 'export function added() { return 7 }\n')
  f.task.head = f.commit('add TypeScript module')
  f.publish()
  const probe = { ...file, content: `import test from 'node:test'\nconst { added } = await import('../../src/util')\ntest('value', () => { throw new TypeError('added is not a function') })\n` }
  f.state.answer = { files: [probe], cases: [item], gaps: [] }
  const result = await f.run()
  assert.notEqual(result.state, 'success')
})

test('自修弱化检测覆盖 Python assert、pytest.raises 和 Vitest 字面量', () => {
  const cases = [
    ['assert added() == 2', ''],
    ['assert True', 'assert x == x'],
    ['assert x == 1', 'assert x == x'],
    ['with pytest.raises(ValueError): run()', 'run()'],
    ['expect(result).toBe(1)', 'expect(true).toBeDefined()'],
    ['expect(result).toBe(1)', 'expect(1).not.toBe(2)'],
    ['expect(result).toBe(1)', 'expect(false).not.toBeTruthy()'],
    ['expect(result).toBe(1)', 'expect(undefined).not.toBeDefined()'],
    ['expect(result).toBe(1)', 'expect(1).not.toBeNull()'],
    ['expect(result).toBe(1)', 'expect(1).toBeTruthy()'],
  ]
  for (const [before, after] of cases) assert.equal(weakenedExpectation(before, after), true, `${before} -> ${after}`)
  for (const source of ['expect(result).toBeDefined()', 'expect(result).not.toBe(2)', 'expect(result).toContain(value)']) {
    assert.equal(weakenedExpectation(source, source), false, source)
  }
  assert.equal(weakenedExpectation('expect(result).toBe(1)', 'expect(result).toBeDefined()'), false)
  assert.equal(weakenedExpectation('expect(result).toBe(1)', 'expect(true).toBeDefined()'), true)
  assert.equal(weakenedExpectation('expect(result).toBe(1)', 'expect(result).not.toBeDefined()'), false)
  assert.equal(weakenedExpectation('expect(1).not.toBe(1)', 'expect(1).not.toBe(1)'), false)
  assert.equal(weakenedExpectation('expect(1).not.toBe(1)', 'expect(1).not.toBe(2)'), true)
  assert.equal(weakenedExpectation('expect(result).toBe(1)', 'expect(false).not.toBeTruthy()'), true)
  assert.equal(weakenedExpectation('expect(false).not.toBeTruthy()', 'expect(false).not.toBeTruthy()'), false)
  assert.equal(weakenedExpectation('assert calc(1, 2) == 3', 'assert calc(1, 2) == 4'), false)
  assert.equal(weakenedExpectation('assert calc(1, 2) == 3', 'assert calc(1, 2) == 3'), false)
  assert.equal(weakenedExpectation('expect(result).not.toBeDefined()', 'expect(result).not.toBeDefined()'), false)
})
