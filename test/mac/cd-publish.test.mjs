import assert from 'node:assert/strict'
import test from 'node:test'
import { renameSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { delivery } from './cd-fixture.mjs'
import { evaluatorStatus } from '../../mac/executor/evidence.ts'
import { item } from './ci-fixture.mjs'

const cd = { merge: 'squash', publish: 'send', health: 'probe', wait: 1 }
const ok = { code: 0, output: '' }
async function merged(t, options = {}) {
  const f = delivery(t, { cd, ...options })
  f.state.shell = (command, { env }) => {
    if (command === 'send') { f.state.live = env.BRUMA_COMMIT; return ok }
    assert.equal(command, 'probe')
    return { code: 0, output: JSON.stringify({ version: f.state.live ?? f.task.base }) }
  }
  f.state.compare = 'behind'
  const result = await f.run()
  assert.equal(result.state, 'success', JSON.stringify(result))
  return f
}

test('发布恢复：冷启动识别已合入，命令和核对分别记账，重启不重发', async t => {
  const f = await merged(t)
  const done = await f.scan(f.make())
  assert.equal(done.state, 'success', JSON.stringify(done)); assert.equal(done.publishedSha, f.state.merged)
  assert.equal(done.verified, true); assert.deepEqual(done.completed, ['版本', '发布', '核对'])
  assert.deepEqual(f.commands, ['probe', 'send', 'probe'])
  const log = f.statuses[f.state.merged].map(r => r.description).reverse().join(' ')
  assert.match(log, /准备发布.*命令成功.*已核验/)
  const size = f.writes.length
  assert.equal((await f.scan(f.make())).verified, true); assert.equal(f.writes.length, size); assert.equal(f.commands.length, 3)
})

test('发布恢复：无 health 只报告命令成功未核验，不重写；只有版本而非合并 SHA 实际发布', async t => {
  const f = delivery(t, { cd: { ...cd, health: undefined } })
  f.put('package.json', '{"version": "1.0.0"}\n'); f.task.head = f.commit('feat: release'); f.publish()
  f.state.shell = (command, { cwd, env }) => {
    assert.equal(command, 'send'); assert.equal(env.BRUMA_COMMIT, f.tip())
    assert.equal(JSON.parse(readFileSync(join(cwd, 'package.json'))).version, '1.1.0'); return ok
  }
  assert.equal((await f.run()).state, 'success')
  const result = await f.scan()
  assert.equal(result.state, 'success', JSON.stringify(result)); assert.match(result.reason, /命令成功，未核验/)
  assert.equal(result.verified, false); assert.notEqual(result.publishedSha, f.state.merged); assert.equal(result.publishedSha, f.tip())
  assert.match(f.g('ls-remote', '--tags', 'origin'), /v1.1.0/); assert.equal(f.g('tag'), '')
  assert.equal((await f.scan(f.make())).verified, false); assert.deepEqual(f.commands, ['send'])
})

for (const mode of ['断电', '写回失败', '关闸', '注销']) test(`发布恢复：命令后${mode}，不明只核对，确认已含目标不重发`, async t => {
  const f = await merged(t), { state } = f
  const path = join(f.project.path, '.bruma/project.yml')
  state.shell = command => {
    if (command === 'probe') return { code: 0, output: JSON.stringify({ version: state.live ?? f.task.base }) }
    if (mode === '断电') throw Error('断电')
    if (mode === '写回失败') state.beforeWrite = () => { throw Error('503') }
    if (mode === '关闸') f.toggle(false)
    if (mode === '注销') renameSync(path, path + '.disabled')
    return ok
  }
  const interrupted = await f.scan()
  assert.equal(interrupted.state, mode === '关闸' ? 'paused' : mode === '注销' ? 'cancelled' : 'verify', JSON.stringify(interrupted))
  assert.deepEqual(f.commands, ['probe', 'send']); assert.ok(interrupted.remaining.includes('核对'))
  if (mode === '关闸') f.toggle(true)
  if (mode === '注销') renameSync(path + '.disabled', path)
  state.beforeWrite = undefined
  const unknown = await f.scan(f.make()); assert.equal(unknown.state, 'verify', JSON.stringify(unknown))
  state.live = state.merged
  const result = await f.scan(f.make()); assert.equal(result.verified, true, JSON.stringify(result))
  assert.equal(f.commands.filter(c => c === 'send').length, 1)
})

test('发布恢复：合并完成即关闸，重新开启按合并事实续跑；发布前目标不明先停', async t => {
  const f = delivery(t, { cd })
  f.state.afterMerge = () => f.toggle(false)
  const done = await f.run()
  assert.equal(done.merge, f.tip()); assert.deepEqual(f.commands, []); assert.ok(done.remaining.includes('发布'))
  f.toggle(true); f.state.shell = () => ({ code: 1, output: 'unknown' })
  assert.equal((await f.scan()).state, 'verify'); assert.deepEqual(f.commands, ['probe'])
  f.state.shell = () => ({ code: 0, output: JSON.stringify({ version: f.state.merged }) })
  const result = await f.scan(f.make()); assert.equal(result.verified, true, JSON.stringify(result)); assert.equal(f.state.merges, 1)
  assert.ok(!f.commands.includes('send'))
})

test('发布结果短暂缺失不能让同进程重做已成功命令；无 health 断电只等核对', async t => {
  const f = await merged(t, { cd: { ...cd, health: undefined } })
  assert.equal((await f.scan()).state, 'success')
  const rows = f.statuses[f.state.merged]
  f.statuses[f.state.merged] = rows.filter(row => row.context !== 'bruma/publish')
  const result = await f.scan(); assert.deepEqual(f.commands, ['send']); assert.equal(result.state, 'success')
  f.statuses[f.state.merged] = rows.slice(1)
  assert.equal((await f.scan(f.make())).state, 'verify'); assert.deepEqual(f.commands, ['send'])
})

test('意图确认写入后、实际命令之前再核证据，目标变更或争议阻断', async t => {
  const f = await merged(t, { ci: true })
  f.state.afterWrite = row => {
    if (row.description?.includes('准备发布')) f.statuses[f.task.head] = f.statuses[f.task.head].filter(r => r.context !== 'bruma/check')
  }
  assert.equal((await f.scan()).state, 'verify'); assert.deepEqual(f.commands, ['probe'])
})

test('发布恢复：明确命令失败才按间隔重试三次；退出码 3 待人工不重发', async t => {
  const f = await merged(t, { cd: { ...cd, health: undefined } })
  f.state.shell = () => ({ code: 1, output: 'failed' })
  assert.equal((await f.scan()).state, 'retry'); assert.equal((await f.scan(f.make())).state, 'retry'); assert.deepEqual(f.commands, ['send'])
  f.state.now += 600001; assert.equal((await f.scan()).state, 'retry')
  f.state.now += 600001; assert.equal((await f.scan()).state, 'failed')
  f.state.now += 600001; assert.equal((await f.scan(f.make())).state, 'failed'); assert.equal(f.commands.length, 3)
  const m = await merged(t, { cd: { ...cd, health: undefined } })
  m.state.shell = () => ({ code: 3, output: 'manual' })
  assert.equal((await m.scan()).state, 'manual'); assert.equal((await m.scan(m.make())).state, 'manual'); assert.deepEqual(m.commands, ['send'])
})

test('发布恢复：双开已合入但逐例证据缺失、配置变更不切版本不发布', async t => {
  const f = await merged(t, { ci: true })
  const rows = f.statuses[f.task.head]
  f.statuses[f.task.head] = rows.filter(row => row.context !== evaluatorStatus(item))
  assert.equal((await f.scan()).state, 'verify'); assert.deepEqual(f.commands, [])
  f.statuses[f.task.head] = rows; f.config.description = 'new'; f.configure()
  assert.equal((await f.scan()).state, 'verify'); assert.equal(f.g('ls-remote', '--tags', 'origin'), '')
  f.config.description = '示例'; f.configure()
  const result = await f.scan(); assert.equal(result.verified, true, JSON.stringify(result)); assert.equal(f.state.checks, 3)
})

test('已明确逐项裁决才合入，续发重查裁决证据；新争议不得沿用', async t => {
  const f = delivery(t, { ci: true, cd: { ...cd, health: undefined }, lanes: { confirm: ['value.mjs'] } })
  f.state.shell = () => ok
  const dispute = evidence => ({ body: '<!-- bruma:dispute -->\n' + JSON.stringify({ pr: `${f.task.repo}#1`, head: f.task.head,
    evalRef: 'refs/bruma/eval/1', test: { testId: `${item.file}::value` }, evidence }) })
  assert.equal((await f.run()).state, 'manual'); f.comments.push(dispute('原争议'))
  const contested = await f.run(); const gated = await f.decide(contested)
  assert.equal((await f.decide(gated)).state, 'success')
  f.comments.push(dispute('另一条证据')); assert.equal((await f.scan(f.make())).state, 'verify'); assert.deepEqual(f.commands, [])
  f.comments.pop()
  const row = await f.scan(f.make()); assert.equal(row.state, 'success', JSON.stringify(row)); assert.deepEqual(f.commands, ['send'])
})

test('版本推送后立即关闸；恢复只发刚切的提交，原子推送和自定义改版各一次', async t => {
  const f = await merged(t, { cd: { ...cd, health: undefined, version: 'bump' } })
  f.state.shell = (command, { cwd }) => {
    if (command === 'bump') f.g('-C', cwd, 'mv', 'base', 'base-new')
    return ok
  }
  f.state.afterVersion = () => f.toggle(false)
  const row = await f.scan()
  assert.equal(row.state, 'paused', JSON.stringify(row)); assert.equal(row.versionSha, f.tip())
  assert.deepEqual(row.writes, ['版本推送']); assert.deepEqual(row.remaining, ['版本', '发布']); assert.equal(f.state.release, undefined)
  f.toggle(true); const done = await f.scan(f.make())
  assert.match(f.state.release?.body ?? '', /add value/)
  assert.equal(done.state, 'success', JSON.stringify(done)); assert.equal(done.publishedSha, f.tip()); assert.equal(f.state.pushes, 1)
  assert.deepEqual(f.commands, ['bump', 'send'])
})

test('自定义改版期间检查被撤销，双开不得推 tag、建 Release 或发布', async t => {
  const f = await merged(t, { ci: true, cd: { merge: 'squash', version: 'bump', publish: 'send' } })
  f.state.shell = () => {
    f.statuses[f.task.head] = f.statuses[f.task.head].filter(row => row.context !== 'bruma/check')
    return ok
  }
  assert.equal((await f.scan()).state, 'verify'); assert.equal(f.g('ls-remote', '--tags', 'origin'), '')
  assert.equal(f.state.release, undefined); assert.deepEqual(f.commands, ['bump'])
})

test('仅版本不显示核对；版本命令中关闸不推送，恢复以 tag 说明建一次 Release', async t => {
  const f = await merged(t, { cd: { merge: 'squash', version: 'bump' } })
  f.state.shell = () => { f.toggle(false); return ok }
  const stopped = await f.scan()
  assert.equal(stopped.state, 'paused', JSON.stringify(stopped)); assert.deepEqual(stopped.remaining, ['版本'])
  assert.equal(f.g('ls-remote', '--tags', 'origin'), '')
  f.toggle(true); f.state.shell = () => ok
  const done = await f.scan(f.make())
  assert.deepEqual(done.completed, ['版本']); assert.equal(done.state, 'success', JSON.stringify(done))
  assert.equal(f.state.release.tag_name, 'v0.1.0'); assert.match(f.state.release.body, /add value/)
  const writes = f.writes.length
  assert.equal((await f.scan(f.make())).state, 'success'); assert.equal(f.writes.length, writes)
})

test('Release 已创建但回包丢失，重启从远端 tag 与 Release 接续，不重复创建', async t => {
  const f = await merged(t, { cd: { merge: 'squash', publish: 'send' } })
  f.state.afterRelease = () => { throw Error('503') }
  assert.equal((await f.scan()).state, 'verify'); assert.deepEqual(f.commands, [])
  assert.equal((await f.scan(f.make())).state, 'success'); assert.deepEqual(f.commands, ['send'])
  assert.equal(f.writes.filter(([p]) => p === '/releases').length, 1); assert.equal(f.state.pushes, 1)
})

test('多提交 rebase 核实受测起点和最终树，首个提交的不可逆裁决也必须保留', async t => {
  const f = delivery(t, { cd: { merge: 'rebase', publish: 'send' }, lanes: { confirm: ['value.mjs'] } })
  f.put('other', 'x'); f.task.head = f.commit('feat: second'); f.publish()
  f.state.shell = () => ok
  assert.equal((await f.decide(await f.run())).state, 'success')
  assert.notEqual(f.g('rev-parse', 'trunk^'), f.task.base)
  const rows = f.statuses[f.task.head]
  f.statuses[f.task.head] = rows.filter(row => row.context !== 'bruma/confirm')
  assert.equal((await f.scan()).state, 'verify'); assert.deepEqual(f.commands, [])
  f.statuses[f.task.head] = rows
  const done = await f.scan(f.make()); assert.equal(done.state, 'success', JSON.stringify(done)); assert.deepEqual(f.commands, ['send'])
})

test('已发出重试命令但结果未知，旧失败记录短暂重现不能再发', async t => {
  const f = await merged(t, { cd: { merge: 'squash', publish: 'send' } })
  f.state.shell = () => ({ code: 1, output: 'failed' })
  assert.equal((await f.scan()).state, 'retry')
  const rows = [...f.statuses[f.state.merged]]
  f.state.now += 600001; f.state.shell = () => { throw Error('断电') }
  assert.equal((await f.scan()).state, 'verify')
  f.statuses[f.state.merged] = rows
  assert.equal((await f.scan()).state, 'verify'); assert.deepEqual(f.commands, ['send', 'send'])
})

test('无独立合并意图的历史 PR 只核对一次，无变化不每轮细查', async t => {
  const f = await merged(t)
  f.statuses[f.task.head] = []
  f.state.activity = { data: { r0: { defaultBranchRef: { name: 'trunk', target: { oid: f.state.merged } },
    pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } } }
  const worker = f.make()
  assert.equal((await f.scan(worker)).state, 'verify')
  const requests = f.state.requests
  await f.scan(worker); assert.equal(f.state.requests, requests); assert.deepEqual(f.commands, [])
})

test('手动合入缺少 bruma/merge 时默认停住，用户绑定当前合入 SHA 后才补发', async t => {
  const f = await merged(t)
  f.statuses[f.task.head] = []
  f.statuses[f.state.merged] = []
  f.state.activity = { data: { r0: { defaultBranchRef: { name: 'trunk', target: { oid: f.state.merged } },
    pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } } }
  const worker = f.make()
  const blocked = await f.scan(worker)
  assert.equal(blocked.state, 'verify', JSON.stringify(blocked))
  const row = worker.status().tasks.find(item => item.kind === 'publish')
  assert.equal(row.state, 'verify'); assert.match(row.reason, /没有独立合并意图/); assert.ok(row.backfill)
  assert.equal(f.state.merges, 1)
  const handle = await worker.backfill(f.project, row.key, row.backfill)
  const done = await handle.done
  assert.equal(done.state, 'success', JSON.stringify(done))
  assert.equal(f.state.merges, 1)
  assert.ok(f.commands.includes('send'))
})

test('已有独立合并意图的 verify 任务不标记为可人工补发', async t => {
  const f = await merged(t)
  f.statuses[f.task.head] = [{ context: 'bruma/merge', state: 'pending', description: '合并意图' }]
  f.statuses[f.state.merged] = []
  f.state.activity = { data: { r0: { defaultBranchRef: { name: 'trunk', target: { oid: f.state.merged } },
    pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } } }
  const worker = f.make()
  await f.scan(worker)
  const row = worker.status().tasks.find(item => item.kind === 'publish')
  assert.equal(row.state, 'verify')
  assert.equal(row.backfill, undefined)
})

test('核验从目标检出运行，线上已有更新提交时单独记录实际版本，不调用发布', async t => {
  const f = await merged(t)
  const observed = 'a'.repeat(40)
  f.state.compare = 'ahead'
  f.state.shell = (command, { cwd }) => {
    assert.equal(command, 'probe'); assert.equal(f.g('-C', cwd, 'rev-parse', 'HEAD'), f.state.merged)
    return { code: 0, output: JSON.stringify({ version: observed }) }
  }
  const done = await f.scan(); assert.equal(done.verified, true, JSON.stringify(done)); assert.equal(done.liveVersion, observed)
  assert.equal((await f.scan(f.make())).liveVersion, observed); assert.deepEqual(f.commands, ['probe'])
})

test('发布恢复：历史直通不追发，下一笔直通也不能跳过不可逆路径', async t => {
  const f = delivery(t, { cd, lanes: { confirm: ['value.mjs'] } })
  f.state.merged = 'x'
  const direct = [{ context: 'bruma/lane', state: 'success', description: '直通：小改动' }]
  f.statuses[f.task.base] = direct
  assert.equal((await f.scan()).state, 'verify')
  f.g('switch', '-q', 'trunk'); f.put('value.mjs', 'new'); const next = f.commit('feat: direct'); f.publish(); f.statuses[next] = direct
  const row = await f.scan(); assert.equal(row.state, 'manual', JSON.stringify(row)); assert.deepEqual(f.commands, [])
})
