import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { taskScheduler, scheduling } from '../../mac/executor/task-scheduler.mjs'
import { taskSource, resumePull, resumePublish } from '../../mac/executor/task-github.mjs'
import { localConfig } from '../../mac/executor/local-projects.mjs'
import { setWorkerEnabled } from '../../mac/cli/worker.mjs'

const sha = i => i.toString(16).padStart(40, '0')
const base = sha(800), branch = 'default/next', repo = 'example/demo'
const target = number => ({ kind: 'pr', number, head: sha(number), branch, base })
const pr = (number, ref = `topic-${number}`, owner = repo) => ({ number, state: 'open', draft: false,
  head: { sha: sha(number), ref, repo: { full_name: owner } }, base: { ref: branch, sha: base } })
const step = (name, run, capability = 'cd') => ({ name, run, capability })
const wait = () => Promise.withResolvers()
const testOptions = { timeout: 5000 }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'queue-')), path = join(dir, 'executor.json')
  const file = join(dir, '.bruma/project.yml')
  mkdirSync(join(dir, '.bruma')); writeFileSync(file, 'description: demo')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const project = { repo, path: dir, revision: 'one', registered: true, ci: true, cd: true }
  const config = localConfig('description: demo\nci: { stages: { test: ok } }\ncd: { check: test, publish: fake }')
  const state = { base, pulls: [pr(1), pr(2)], calls: [], statuses: {}, commits: {}, merged: {} }
  const request = async route => {
    if (route === 'graphql') throw Error('批量查询不可用')
    const url = new URL('https://example.invalid/' + route)
    const endpoint = url.pathname.slice(`/repos/${repo}`.length)
    state.calls.push(endpoint + url.search)
    const page = Number(url.searchParams.get('page'))
    const rows = list => list.slice((page - 1) * 100, page * 100)
    if (!endpoint) return { full_name: repo, default_branch: branch }
    if (endpoint === '/branches/default%2Fnext') return { commit: { sha: state.base } }
    if (endpoint === '/pulls') return rows(state.pulls)
    if (endpoint.startsWith('/pulls/')) return state.pulls.find(p => p.number === Number(endpoint.split('/')[2])) ?? { state: 'closed' }
    const [, , ref, part] = endpoint.split('/')
    if (part === 'statuses' && state.unavailable === ref) throw Error('503')
    if (part === 'statuses') return rows(state.statuses[ref] ?? [])
    if (part === 'pulls') return rows(state.merged[ref] ?? [])
    if (endpoint.startsWith('/commits/')) return state.commits[ref] ?? { sha: ref, files: [{ filename: 'src/code' }] }
    throw new Error(route)
  }
  const source = (p, validate) => ({ ...taskSource(p, request, validate), remember: async () => {} })
  const admit = async () => ({ ...project, config })
  const make = options => taskScheduler(path, {}, { source, request, admit, ...options })
  const enabled = value => setWorkerEnabled(value, path)
  const drain = async queue => {
    const errors = await queue.scan([project]); assert.deepEqual(errors, [])
    while (!queue.idle()) await new Promise(resolve => setImmediate(resolve))
    return queue.status().tasks
  }
  return { project, file, config, make, source, request, state, enabled, drain }
}

test('发现：非 main、分页、普通草稿和 fork/工单过滤；状态跨页取最新，单项评估不认声明', testOptions, async t => {
  const { state, make, drain } = fixture(t)
  const draft = { ...pr(2), draft: true }
  state.pulls = [...Array(100).fill(draft), pr(3, 'topic', 'fork/demo'), pr(4, 'bruma/deadbeef'),
    { ...pr(5), draft: true, labels: [{ name: '打回待修' }] }, pr(6), pr(7)]
  state.statuses[sha(5)] = [...Array(100).fill({ context: 'other' }), { context: 'bruma/eval/123', state: 'failure' }]
  state.statuses[sha(6)] = [{ context: 'bruma/confirm', state: 'failure' }]
  state.statuses[sha(7)] = [{ context: 'bruma/evaluation', state: 'success' }, { context: 'bruma/check', state: 'success' }, { context: 'bruma/check', state: 'failure' }]
  const started = []
  const results = await drain(make({ ship: ({ task }) => [step('测试', () => { started.push(task.number) }, 'ci')] }))
  assert.deepEqual(started, [7])
  assert.deepEqual(results.map(task => [task.number, task.state]), [[5, 'repair'], [6, 'manual'], [7, 'success'], [undefined, 'verify']])
  assert.ok(state.calls.some(s => s.includes('base=default%2Fnext') && s.endsWith('&page=2')))
  assert.ok(state.calls.some(s => s.includes('/statuses?') && s.endsWith('&page=2')))
  assert.equal(resumePull(new Map([['bruma/merge', { state: 'failure' }]])).state, 'failed')
  assert.equal(resumePull(new Map([['bruma/review', { state: 'failure', description: '超过轮数，交给人' }]])).state, 'manual')
})

test('扫描跳过基线落后的 PR，清理旧任务并继续处理后续 PR 和新合入的发布', testOptions, async t => {
  const { state, make, drain } = fixture(t)
  const runs = [], next = sha(801)
  state.pulls = [pr(1)]
  state.statuses[sha(1)] = [{ context: 'bruma/confirm', state: 'pending' }]
  const queue = make({ ship: ({ task }) => [step('执行', () => { runs.push(task.number ?? task.merge) })] })
  assert.equal((await drain(queue)).find(task => task.number === 1).state, 'manual')

  state.base = next
  state.pulls.push({ ...pr(2), base: { ref: branch, sha: next } })
  state.commits[next] = { sha: next, files: [{ filename: 'code' }], parents: [{ sha: base }] }
  state.merged[next] = [{ ...pr(3), state: 'closed', merged_at: '2021-01-01T00:00:00Z', merge_commit_sha: next }]
  state.statuses[sha(3)] = [{ context: 'bruma/review', state: 'success' }, { context: 'bruma/check', state: 'success' }]
  const tasks = await drain(queue)
  assert.deepEqual(runs, [2, next])
  assert.deepEqual(tasks.map(task => [task.number ?? task.merge, task.state]), [[2, 'success'], [next, 'success']])
  assert.deepEqual(queue.status().branches[repo], { branch, base: next })
})

for (const field of ['head', 'base']) test(`扫描遇到无效的 PR ${field} SHA 仍报错`, testOptions, async t => {
  const { state, make, project } = fixture(t)
  state.pulls[0].base.sha = sha(799)
  state.pulls[0][field].sha = 'invalid'
  const queue = make()
  assert.match((await queue.scan([project]))[0].error, /PR #1/)
  assert.deepEqual(queue.status().tasks, [])
})

test('off 发生在整页草稿返回时：停止后续远端请求，不等所有分页读完', testOptions, async t => {
  const { project, request, state, enabled, make } = fixture(t)
  state.pulls = Array(100).fill({ ...pr(1), draft: true })
  const queue = make({ source: (p, validate) => ({ ...taskSource(p, async route => {
    const result = await request(route)
    if (route.includes('/pulls?')) enabled(false)
    return result
  }, validate), remember: async () => {} }) })
  assert.deepEqual(await queue.scan([project]), [])
  assert.ok(state.calls.at(-1).endsWith('page=1'), state.calls.join('\n'))
  assert.deepEqual(queue.status().tasks, [])
})

test('同仓：先占位再读证据，自动和并发手动共用任务；热换不另建队列，成功不重复执行', testOptions, async t => {
  const { project, make, source, state } = fixture(t)
  const entered = wait(), release = wait(), shared = scheduling(), calls = []
  let readers = 0
  const options = { shared, source: p => {
    const remote = source(p)
    return { ...remote, async evidence(...args) {
      readers++; entered.resolve(); await release.promise
      return remote.evidence(...args)
    } }
  }, ship: ({ task }) => [step('处理', async ({ write }) => write(() => { calls.push(task.number) }))] }
  const queue = make(options)
  await queue.scan([project]); await entered.promise
  const one = queue.ship(project, target(1)), two = queue.ship(project, target(2))
  assert.equal(readers, 1); assert.equal(two.task.state, 'queued')
  assert.strictEqual(one, queue.ship(project, target(1)))
  const replacement = make(options)
  assert.strictEqual(replacement.ship(project, target(1)), one)
  release.resolve()
  await Promise.all([one.done, two.done])
  assert.deepEqual(calls, [1, 2]); assert.equal(one.task.state, 'success')
  assert.equal((await replacement.ship(project, target(1)).done).state, 'success')
  assert.deepEqual(calls, [1, 2])
  assert.equal(state.calls.filter(s => s.startsWith(`/commits/${sha(1)}/statuses`)).length, 2)
})

test('off：当前步骤完成后停，保留完成和剩余动作；手动拒绝，重开重新读证据', testOptions, async t => {
  const { make, project, enabled, state, drain } = fixture(t)
  const entered = wait(), release = wait(), actions = []
  const queue = make({ ship: () => [step('测试', async () => { entered.resolve(); await release.promise; actions.push('测试') }, 'ci'), step('合并', () => actions.push('合并'))] })
  const first = queue.ship(project, target(1)), second = queue.ship(project, target(2))
  await entered.promise
  enabled(false); await queue.scan([project]); assert.match(first.task.stopping, /关闭/)
  assert.throws(() => queue.ship(project, target(1)), /关闭/)
  release.resolve()
  assert.equal((await first.done).state, 'paused'); assert.equal((await second.done).state, 'paused')
  assert.deepEqual(first.task.completed, ['测试']); assert.deepEqual(first.task.remaining, ['合并'])
  assert.deepEqual(actions, ['测试'])
  state.pulls = [pr(1)]; state.statuses[sha(1)] = [{ context: 'bruma/check', state: 'failure' }]
  enabled(true); const result = await drain(queue)
  assert.equal(result.find(row => row.number === 1).state, 'repair'); assert.deepEqual(actions, ['测试'])
})

test('注销：排队立即取消，运行步骤内第二次写入也重验；立即恢复不能复活旧队列', testOptions, async t => {
  const { make, file, project } = fixture(t)
  const entered = wait(), release = wait(), writes = []
  const queue = make({ ship: () => [step('两次写', async ({ write }) => {
    await write(() => writes.push(1)); entered.resolve(); await release.promise
    await write(() => writes.push(2))
  })] })
  const active = queue.ship(project, target(1)), queued = queue.ship(project, target(2))
  await entered.promise
  renameSync(file, file + '.disabled'); await queue.scan([])
  assert.equal(queued.task.state, 'cancelled')
  renameSync(file + '.disabled', file); release.resolve()
  assert.equal((await active.done).state, 'cancelled'); assert.equal((await queued.done).state, 'cancelled')
  assert.deepEqual(writes, [1])
  assert.deepEqual(active.task.writes, ['两次写'])
  assert.deepEqual(active.task.remaining, ['两次写'])
  assert.equal(active.task.stopping, undefined)
})

test('写入后结果不明，下一轮没有新证据不能重做；保留已发生的动作直到对账', testOptions, async t => {
  const { make, project, state, drain } = fixture(t)
  state.pulls = [pr(1)]
  const writes = []
  const queue = make({ ship: () => [step('合并', async ({ write }) => {
    await write(() => writes.push('已发出'))
    throw Error('结果未知')
  })] })
  assert.equal((await queue.ship(project, target(1)).done).state, 'verify')
  const [task] = await drain(queue)
  assert.deepEqual(writes, ['已发出'])
  assert.equal(task.state, 'verify'); assert.deepEqual(task.writes, ['合并'])
  assert.deepEqual(task.remaining, ['合并'])
  assert.equal(state.calls.filter(s => s.startsWith(`/commits/${sha(1)}/statuses`)).length, 2)
})

test('补扫：默认分支无法核实不借用前一轮的分支，不发起任务', testOptions, async t => {
  const { make, state, project, drain } = fixture(t)
  const queue = make()
  await drain(queue); state.base = null; state.calls.length = 0
  assert.match((await queue.scan([project]))[0].error, /默认分支/)
  assert.deepEqual(queue.status().branches, {})
  assert.deepEqual(state.calls, ['', '/branches/default%2Fnext'])
})

for (const change of ['head', 'base', '配置', 'off→on']) test(`写前重查：${change} 变化取消旧目标`, testOptions, async t => {
  const { make, project, state, file, enabled } = fixture(t)
  const writes = []
  const queue = make({ ship: () => [step('核对', async ({ write }) => {
    if (change === 'head') state.pulls[0].head.sha = sha(9)
    if (change === 'base') state.base = sha(801)
    if (change === '配置') writeFileSync(file, 'description: new')
    if (change === 'off→on') { enabled(false); enabled(true) }
    await write(() => writes.push('不应写'))
  })] })
  assert.equal((await queue.ship(project, target(1)).done).state, 'cancelled')
  assert.deepEqual(writes, [])
})

test('发布：跳过版本和文档，分页找真正合并的 PR，旧记录不足不追发；不按旧 PR 的更新时间选版本', testOptions, async t => {
  const { make, state, drain } = fixture(t)
  const merge = sha(798), writes = []
  state.pulls = []
  state.commits[base] = { sha: base, commit: { message: 'chore: release 1.2.3' }, files: [{ filename: 'package.json' }], parents: [{ sha: sha(799) }] }
  state.commits[sha(799)] = { sha: sha(799), files: [{ filename: 'docs/guide.md' }], parents: [{ sha: merge }] }
  const merged = { ...pr(4), state: 'closed', merged_at: '2021-01-01T00:00:00Z', merge_commit_sha: merge }
  state.merged[merge] = [...Array(100).fill({ ...merged, merge_commit_sha: sha(2) }), merged]
  const makeNew = () => make({ ship: ({ task, evidence }) => [step('发布', () => {
    writes.push([task.merge, evidence.pull.number]); return { publishedSha: base }
  })] })
  assert.equal((await drain(makeNew()))[0].state, 'verify'); assert.deepEqual(writes, [])
  state.statuses[merge] = [{ context: 'bruma/publish', state: 'failure', description: '第 1 次发布没成', created_at: '2021-01-02T00:00:00Z' }]
  state.statuses[sha(4)] = [{ context: 'bruma/review', state: 'success' }, { context: 'bruma/check', state: 'success' }]
  const result = (await drain(makeNew()))[0]
  assert.equal(result.state, 'success'); assert.equal(result.publishedSha, base)
  assert.deepEqual(writes, [[merge, 4]])
  state.statuses[merge].unshift({ context: 'bruma/publish', state: 'success' })
  assert.equal((await drain(makeNew()))[0].state, 'success'); assert.equal(writes.length, 1)
  assert.ok(!state.calls.some(s => s.startsWith(`/commits/${sha(2)}`)))
})

test('最新合并也不能只凭 PR 已合并就发布：核对对应 head 的交付证据', testOptions, async t => {
  const { make, state, drain } = fixture(t)
  state.pulls = []
  const calls = [], queue = make({ ship: () => [step('发布', () => calls.push(1))] })
  await drain(queue)
  const next = sha(801)
  state.base = next
  state.commits[next] = { sha: next, files: [{ filename: 'code' }], parents: [{ sha: base }] }
  state.merged[next] = [{ ...pr(42), state: 'closed', merged_at: '2021-01-01T00:00:00Z', merge_commit_sha: next }]
  state.statuses[sha(42)] = [{ context: 'bruma/review', state: 'success' }, { context: 'bruma/check', state: 'failure' }]
  const [result] = await drain(queue)
  assert.deepEqual(calls, []); assert.equal(result.state, 'verify')
})

test('手动入口不能指定旧合入 SHA 绕开最新提交核验', testOptions, async t => {
  const { make, state, project } = fixture(t)
  const old = sha(17), writes = []
  state.merged[old] = [{ ...pr(8), merged_at: '2021-01-01T00:00:00Z', merge_commit_sha: old }]
  state.statuses[old] = [{ context: 'bruma/publish', state: 'failure', description: '第 1 次发布没成', created_at: '2021-01-01T00:00:00Z' }]
  state.statuses[sha(8)] = [{ context: 'bruma/review', state: 'success' }, { context: 'bruma/check', state: 'success' }]
  const queue = make({ ship: () => [step('发布', () => writes.push(old))] })
  const result = await queue.ship(project, { branch, base, kind: 'publish', environment: 'default', merge: old }).done
  assert.deepEqual(writes, []); assert.equal(result.state, 'cancelled')
})

test('重开、热换发生在旧步骤结束前：不能并行，也不能丢掉立即补扫', testOptions, async t => {
  const { make, state, project, enabled } = fixture(t)
  const shared = scheduling(), started = wait(), release = wait(), writes = []
  state.pulls = [pr(1)]
  const queue = make({ shared, ship: () => [step('旧步骤', async () => { started.resolve(); await release.promise })] })
  const first = queue.ship(project, target(1)); await started.promise
  enabled(false); queue.stop(); enabled(true)
  const replacement = make({ shared, ship: () => [step('新步骤', () => { writes.push(1) })] })
  await replacement.scan([project]); assert.deepEqual(writes, [])
  release.resolve(); await first.done
  while (!replacement.idle()) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes, [1])
})

test('直通：仅处理在线观察到的最新目标；缺检查、历史无结果、核对失败或尝试耗尽不发布', testOptions, async t => {
  const { state, make, drain, config } = fixture(t)
  state.pulls = []
  const lane = { context: 'bruma/lane', state: 'success', description: '直通：小改动' }
  const check = { context: 'bruma/check', state: 'success' }
  state.statuses[base] = [lane, check]
  const writes = []
  const queue = make({ ship: ({ task }) => [step('发布', () => { writes.push(task.merge) })] })
  assert.equal((await drain(queue))[0].state, 'verify')
  const next = sha(801); state.base = next
  state.commits[next] = { sha: next, files: [{ filename: 'code' }], parents: [{ sha: base }] }
  state.statuses[next] = [lane, check]
  assert.equal((await drain(queue))[0].state, 'success')
  await drain(queue); assert.deepEqual(writes, [next])
  const checkResult = publish => resumePublish(new Map([['bruma/lane', lane], ['bruma/check', check], ['bruma/publish', publish]]), null, config.cd, true)?.state
  assert.equal(resumePublish(new Map([['bruma/lane', lane]]), null, config.cd, true).state, 'verify')
  assert.equal(checkResult({ state: 'pending' }), 'verify')
  const failure = { state: 'failure', created_at: new Date().toISOString() }
  assert.equal(checkResult({ ...failure, description: '第 1 次核对线上版本没成' }), 'verify')
  assert.equal(checkResult({ ...failure, description: '第 1 次发布没成' }), 'retry')
  assert.equal(checkResult({ ...failure, description: '第 3 次发布没成' }), 'failed')
})

const direct = [{ context: 'bruma/lane', state: 'success', description: '直通：小改动' }, { context: 'bruma/check', state: 'success' }]
const published = [{ context: 'bruma/publish', state: 'success' }]
function glimpse(state) {
  return { defaultBranchRef: { name: branch, target: { oid: state.base } }, pullRequests: {
    pageInfo: { hasNextPage: false }, nodes: state.pulls.map(p => ({ number: p.number, headRefOid: p.head.sha,
      isDraft: p.draft, updatedAt: p.updatedAt, labels: { nodes: p.labels ?? [] } })),
  } }
}

test('批量探测：只有 PR 基线追上默认分支时，下一轮恢复调度', testOptions, async t => {
  const { state, make, drain } = fixture(t)
  state.pulls = [pr(1)]
  state.pulls[0].base.sha = sha(799)
  state.statuses[base] = published
  const runs = []
  const queue = make({ request: async (route, { query }) => {
    const r0 = glimpse(state)
    if (query.includes('baseRefOid')) r0.pullRequests.nodes[0].baseRefOid = state.pulls[0].base.sha
    return { data: { r0 } }
  }, ship: ({ task }) => [step('检查', () => { runs.push(task.number) }, 'ci')] })
  await drain(queue); assert.deepEqual(runs, [])
  state.pulls[0].base.sha = base
  await drain(queue); assert.deepEqual(runs, [1])
})

test('批量探测：16 个各有两个未变化 PR 的项目，按 90 秒一轮，整小时只兜底细查一次', { timeout: 15000 }, async t => {
  const { state, project, config, make, request } = fixture(t)
  const projects = Array.from({ length: 16 }, (_, i) => ({ ...project, repo: `example/demo${i}`, path: join(project.path, String(i)) }))
  // 既有明确成功的，也有无发布记录的历史提交。二者都不该让所有 PR 反复细查。
  state.statuses[base] = published
  for (const p of state.pulls) state.statuses[p.head.sha] = [{ context: 'bruma/confirm', state: 'pending' }]
  let now = 0, batches = 0, lastQuery
  const queue = make({ now: () => now, admit: async path => ({ ...projects.find(p => p.path === path), config }),
    request: async (route, { query }) => {
      assert.equal(route, 'graphql'); batches++; lastQuery = query
      return { data: Object.fromEntries(projects.map((_, i) => [`r${i}`, glimpse(state)])) }
    },
    source: (p, validate) => ({ ...taskSource(p, async route => {
      const result = await request(route.replace(p.repo, repo))
      if (route.includes(`/commits/${base}/statuses`) && projects.indexOf(p) % 2) return direct
      return JSON.parse(JSON.stringify(result).replaceAll(repo, p.repo))
    }, validate), remember: async () => {} }),
  })
  const scan = async () => {
    assert.deepEqual(await queue.scan(projects), [])
    while (!queue.idle()) await new Promise(resolve => setImmediate(resolve))
  }
  await scan(); assert.equal(queue.status().tasks.length, 48)
  const full = state.calls.length
  state.calls.length = 0; batches = 0
  for (let i = 0; i < 40; i++) { now += 90_000; await scan() }
  assert.equal(state.calls.length, full); assert.equal(batches, 40)
  assert.equal(lastQuery.match(/: repository\(/g).length, 16)
  assert.match(lastQuery, /headRefOid/); assert.match(lastQuery, /updatedAt/); assert.match(lastQuery, /contexts/)
})

test('批量探测：PR 重开、登记、配置、总闸、查询失败、截断和重试均唤醒细查', testOptions, async t => {
  const { make, state, drain, project, enabled } = fixture(t)
  state.pulls = [pr(1)]; state.statuses[base] = published
  let fail = false, truncated = false, tries = 0
  const queue = make({ request: async () => {
    if (fail) throw Error('503')
    const r0 = glimpse(state); r0.pullRequests.pageInfo.hasNextPage = truncated
    return { data: { r0 } }
  }, ship: () => [step('检查', () => ++tries === 1 ? { state: 'retry', reason: '稍后' } : undefined, 'ci')] })
  const scan = async due => { state.calls.length = 0; await drain(queue); assert.equal(state.calls.length > 0, due) }
  await scan(true); await scan(true); assert.equal(tries, 2); await scan(false)
  state.pulls = []; await scan(true); state.pulls = [pr(1)]; await scan(true); await scan(false)
  state.pulls[0].updatedAt = '2026-12-20T00:00:00Z'; await scan(true)
  project.revision = 'two'; await scan(true); await scan(false)
  await queue.scan([]); await scan(true)
  enabled(false); await scan(false); enabled(true); await scan(true)
  fail = true; await scan(true); fail = false; truncated = true; await scan(true); await scan(true)
})

test('批量探测：正在执行时同一 head 的证据改变，下轮必须在收尾后重新核对', testOptions, async t => {
  const { make, project, state, drain } = fixture(t)
  state.pulls = [pr(1)]; state.statuses[base] = published
  const entered = wait(), release = wait()
  const queue = make({ request: async () => ({ data: { r0: glimpse(state) } }),
    ship: () => [step('检查', async () => { entered.resolve(); await release.promise }, 'ci')] })
  await queue.scan([project]); await entered.promise
  state.pulls[0].updatedAt = '2026-12-20T00:00:00Z'
  state.statuses[sha(1)] = [{ context: 'bruma/confirm', state: 'pending' }]
  await queue.scan([project]); release.resolve()
  while (!queue.idle()) await new Promise(resolve => setImmediate(resolve))
  assert.equal((await drain(queue)).find(t => t.number === 1).state, 'manual')
})

for (const fault of ['503', '末步 off']) test(`已写成功不因${fault}重复执行`, testOptions, async t => {
  const { make, project, state, enabled } = fixture(t)
  const writes = []
  const queue = make({ ship: () => [step('留证', async ({ write }) => {
    await write(() => writes.push('成功'))
    if (fault === '末步 off') enabled(false)
  }, 'ci')] })
  const run = () => queue.ship(project, target(1)).done
  const first = await run()
  assert.deepEqual(first.remaining, [])
  if (fault === '503') {
    state.unavailable = sha(1)
    const pending = await run()
    assert.equal(pending.state, 'success'); assert.match(pending.pending, /503/)
    state.unavailable = null
  } else { await queue.scan([project]); enabled(true) }
  const last = await run()
  assert.deepEqual(writes, ['成功']); assert.equal(last.state, 'success')
  assert.equal(first.state, 'success')
})

for (const fault of ['503', '直通证据迟到']) test(`新候选经${fault}恢复后仅执行一次；冷启动不追发`, testOptions, async t => {
  const { make, state, drain } = fixture(t)
  state.pulls = []; state.statuses[base] = published
  const writes = [], next = sha(801)
  const create = () => make({ request: async () => ({ data: { r0: glimpse(state) } }),
    ship: ({ task }) => [step('记录目标', ({ write }) => write(() => writes.push(task.merge)))] })
  const queue = create(); await drain(queue)
  state.base = next; state.commits[next] = { sha: next, files: [{ filename: 'code' }], parents: [{ sha: base }] }
  if (fault === '503') state.unavailable = next
  assert.equal((await drain(queue))[0].state, fault === '503' ? 'retry' : 'verify')
  assert.deepEqual(writes, []); state.unavailable = null; state.statuses[next] = direct
  assert.equal((await drain(queue))[0].state, 'success')
  state.pulls = [pr(2)]; state.pulls[0].base.sha = next
  state.statuses[sha(2)] = [{ context: 'bruma/confirm', state: 'pending' }]
  assert.equal((await drain(queue)).find(task => task.merge === next).state, 'success')
  state.pulls = []
  assert.equal((await drain(create()))[0].state, 'verify'); assert.deepEqual(writes, [next])
})

test('文档双亲合并的没单独发布成功标记不遮住第一父的代码重试，重命名不能误跳', testOptions, async t => {
  const { make, state, drain } = fixture(t)
  const code = sha(799), other = sha(12), writes = []
  state.pulls = []
  state.commits[base] = { sha: base, parents: [{ sha: code }, { sha: other }], files: [{ filename: 'docs/guide.md' }] }
  state.statuses[base] = [{ ...published[0], description: '只改了文档，没单独发布' }]
  state.statuses[code] = [...direct, { context: 'bruma/publish', state: 'failure', description: '第 1 次发布没成', created_at: '2021-01-02T00:00:00Z' }]
  const queue = make({ ship: ({ task }) => [step('记录目标', () => writes.push(task.merge))] })
  const [result] = await drain(queue)
  assert.equal(result.merge, code); assert.deepEqual(writes, [code]); assert.ok(!state.calls.some(r => r.includes(other)))
  state.commits[base].files[0].previous_filename = 'src/app.ts'
  const [unknown] = await drain(queue)
  assert.equal(unknown.merge, base); assert.equal(unknown.state, 'verify'); assert.deepEqual(writes, [code])
})

test('即时 shipPull queued 只在核验 PR 并进入队列后完成，done 保留完整执行等待', testOptions, async t => {
  const { make, project, source, state } = fixture(t)
  state.pulls = [pr(9)]
  const entered = wait(), release = wait(), executing = wait(), finish = wait()
  const queue = make({ source: (p, validate) => {
    const remote = source(p, validate)
    return { ...remote, async pull(...args) { entered.resolve(); await release.promise; return remote.pull(...args) } }
  }, ship: () => [step('等待', async () => { executing.resolve(); await finish.promise }, 'ci')] })
  const handle = queue.shipPull(project, 9)
  let queued = false
  void handle.queued.then(() => { queued = true })
  await entered.promise
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(queued, false)
  release.resolve()
  const accepted = await handle.queued
  assert.equal(accepted.queued, true)
  assert.equal(accepted.task.number, 9)
  await executing.promise
  assert.equal(handle.task.state, 'running')
  let done = false
  void handle.done.then(() => { done = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(done, false)
  finish.resolve()
  assert.equal((await handle.done).state, 'success')
})

test('即时 shipPull：不依赖预先扫描，并发去重并与定时扫描共用同仓队列不死锁不重跑', testOptions, async t => {
  const { make, project, source, state } = fixture(t)
  state.pulls = [pr(9)]
  const pullEntered = wait(), pullRelease = wait()
  const runs = []
  let pullReads = 0
  const queue = make({
    source: (p, validate) => {
      const remote = source(p, validate)
      return {
        ...remote,
        async pull(target, number) {
          pullReads++
          pullEntered.resolve()
          await pullRelease.promise
          return remote.pull(target, number)
        },
      }
    },
    ship: ({ task }) => [step('执行', async ({ write }) => write(() => { runs.push(task.number) }), 'ci')],
  })
  // 未扫描时并发调用两次 shipPull，并在读取 PR 期间穿插一次定时扫描。
  const first = queue.shipPull(project, 9)
  const second = queue.shipPull(project, 9)
  assert.strictEqual(first, second)
  await pullEntered.promise
  const scanning = queue.scan([project])
  pullRelease.resolve()
  const [doneA, doneB] = await Promise.all([first.done, second.done, scanning])
  while (!queue.idle()) await new Promise(resolve => setImmediate(resolve))
  assert.equal(doneA.state, 'success')
  assert.equal(doneB.key, doneA.key)
  assert.equal(pullReads, 1)
  assert.deepEqual(runs, [9])
  assert.equal(queue.status().branches[repo].branch, branch)
})

test('扫描已在执行：shipPull 立即复用同一任务，另一 PR 先回执再串行校正分支和执行', testOptions, async t => {
  const { make, source, project, state } = fixture(t)
  const entered = wait(), release = wait(), events = []
  state.pulls = [pr(1)]
  const queue = make({ source: (...args) => ({ ...source(...args), async remember() { events.push('分支') } }),
    ship: ({ task }) => [step('执行', async () => {
      events.push(task.number)
      if (task.number === 1) { entered.resolve(); await release.promise; events.push('收尾') }
    })] })
  await queue.scan([project]); await entered.promise
  const running = queue.status().tasks.find(task => task.number === 1)
  state.pulls.push(pr(2))
  const same = queue.shipPull(project, 1), next = queue.shipPull(project, 2)
  const replies = await Promise.race([Promise.all([same.queued, next.queued]), new Promise(resolve => setImmediate(resolve))])
  assert.ok(replies, '回执不应等待同仓任务收尾')
  assert.strictEqual(replies[0].task, running)
  assert.strictEqual(same.task, running)
  assert.equal(replies[1].task.state, 'queued')
  assert.strictEqual((await queue.shipPull(project, 2).queued).task, next.task)
  assert.deepEqual(events, ['分支', 1])
  assert.ok(!state.calls.some(route => route.startsWith(`/commits/${sha(2)}/statuses`)))
  release.resolve()
  assert.strictEqual(await same.done, running)
  assert.equal((await next.done).state, 'success')
  assert.deepEqual(events, ['分支', 1, '收尾', '分支', 2])
  assert.equal(queue.idle(), true)
})

for (const change of ['head', 'base']) test(`shipPull 执行期间 ${change} 改变，新快照立即入队且不复用旧查询`, testOptions, async t => {
  const { make, project, state } = fixture(t)
  const entered = wait(), release = wait(), runs = []
  const queue = make({ ship: ({ task }) => [step('执行', async ({ guard }) => {
    runs.push(task[change]); entered.resolve(); await release.promise; await guard()
  })] })
  const old = queue.shipPull(project, 1)
  await entered.promise
  if (change === 'head') state.pulls[0].head.sha = sha(901)
  if (change === 'base') { state.pulls[0].base.sha = sha(901); state.base = sha(901) }
  const next = queue.shipPull(project, 1)
  const { task } = await next.queued
  assert.equal(task[change], sha(901))
  assert.equal(task.state, 'queued')
  assert.deepEqual(runs, [old.task[change]])
  release.resolve()
  assert.equal((await old.done).state, 'cancelled')
  assert.equal((await next.done).state, 'success')
  assert.deepEqual(runs, [old.task[change], sha(901)])
})

for (const change of ['关闭', '注销', 'off']) test(`shipPull 排队后${change}，不校正分支也不执行`, testOptions, async t => {
  const { make, source, project, enabled, state, file } = fixture(t)
  const entered = wait(), release = wait(), events = []
  const queue = make({ source: (...args) => ({ ...source(...args), async remember() { events.push('分支') } }),
    ship: ({ task }) => [step('执行', async () => { events.push(task.number); entered.resolve(); await release.promise })] })
  const first = queue.ship(project, target(1))
  await entered.promise
  const second = queue.shipPull(project, 2)
  await second.queued
  if (change === '关闭') state.pulls[1].state = 'closed'
  if (change === '注销') { renameSync(file, file + '.disabled'); await queue.scan([]) }
  if (change === 'off') { enabled(false); await queue.scan([project]) }
  release.resolve()
  await first.done
  assert.equal((await second.done).state, change === 'off' ? 'paused' : 'cancelled')
  assert.deepEqual(events, [1])
  assert.deepEqual(queue.status().branches, {})
})

test('即时 shipPull 校验 PR 状态：关闭、草稿、fork、非默认分支、工单分支和过期 base 均拒绝', testOptions, async t => {
  const { make, project, state } = fixture(t)
  state.pulls = [
    { ...pr(10), state: 'closed' },
    { ...pr(11), draft: true },
    pr(12, 'topic', 'fork/demo'),
    { ...pr(13), base: { ref: 'other', sha: base } },
    pr(14, 'bruma/deadbeef'),
    { ...pr(15), base: { ref: branch, sha: sha(999) } },
    { ...pr(16), draft: true, labels: [{ name: '打回待修' }] },
  ]
  const runs = []
  const queue = make({ ship: ({ task }) => [step('执行', () => { runs.push(task.number) }, 'ci')] })
  for (const [number, pattern] of [
    [10, /已关闭或已合并/],
    [11, /草稿/],
    [12, /外部 fork/],
    [13, /不是默认分支/],
    [14, /中台工单分支/],
    [15, /基准提交/],
    [999, /已关闭或已合并|找不到/],
  ]) {
    await assert.rejects(() => queue.shipPull(project, number).done, pattern)
  }
  assert.equal((await queue.shipPull(project, 16).done).state, 'success')
  assert.deepEqual(runs, [16])
})
