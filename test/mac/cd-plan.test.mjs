import assert from 'node:assert/strict'
import test from 'node:test'
import { delivery } from './cd-fixture.mjs'
import { item, file } from './ci-fixture.mjs'
import { evaluatorStatus } from '../../mac/executor/evidence.ts'

const risk = { confirmPaths: ['value.mjs'] }
const dispute = f => f.comments.push({ body: '<!-- bruma:dispute -->\n' + JSON.stringify({ pr: `${f.task.repo}#1`, head: f.task.head,
  evalRef: 'refs/bruma/eval/1', test: { testId: `${item.file}::value` }, evidence: '逐例核对' }) })

test('CD-only 自动与手动共队列，按指定 head 合并；不跑模型、检查，不推作者分支', async t => {
  const f = delivery(t)
  assert.deepEqual(await f.queue.scan([f.project]), [])
  const a = f.queue.ship(f.project, f.task)
  assert.equal(a, f.queue.ship(f.project, f.task))
  const result = await a.done
  assert.equal(result.state, 'success', JSON.stringify(result)); assert.equal(result.merge, f.tip())
  assert.deepEqual([f.state.merges, f.state.models, f.state.checks], [1, 0, 0]); assert.deepEqual(f.commands, [])
  assert.equal(f.g('rev-parse', 'author'), f.task.head)
  assert.deepEqual(f.writes.map(([p, row]) => row.context ?? p), ['bruma/merge', '/pulls/1/merge'])
})

test('小改动也先过不可逆门禁：评论不能批准，重启、拒绝不放行；本机明确批准才合并', async t => {
  const f = delivery(t, risk)
  const first = await f.run()
  assert.equal(first.state, 'manual'); assert.match(first.reason, /value.mjs/)
  f.comments.push({ body: JSON.stringify({ ...first.decision, choice: 'approve' }) })
  assert.equal((await f.run(f.make())).state, 'manual'); assert.equal(f.writes.length, 1)
  const denied = await f.decide(first, 'reject')
  assert.equal(denied.state, 'manual'); assert.equal(f.state.merges, 0)
  assert.equal(f.writes.at(-1)[1].state, 'failure')
  const passed = await f.decide(denied)
  assert.equal(passed.state, 'success', JSON.stringify(passed)); assert.equal(f.state.merges, 1)
  assert.ok(f.writes.some(([, r]) => r.context === 'bruma/confirm' && r.state === 'success'))
})

test('裁决过期、换头、换 base、改配置不能放行旧目标；合并前最后一次关闸生效', async t => {
  const f = delivery(t, risk)
  const old = await f.run()
  f.state.now += 24 * 3600_000
  assert.throws(() => f.decide(old), /过期/)
  const next = await f.run(); assert.throws(() => f.decide(old), /当前待裁决项/)
  f.put('other', 'x'); f.task.head = f.commit('new'); f.publish()
  assert.equal((await f.decide(next)).state, 'cancelled')
  const moved = await f.run(); assert.notEqual(moved.decision.id, old.decision.id)
  f.g('switch', '-q', 'trunk'); f.put('base', 'new'); f.task.base = f.commit('base'); f.g('switch', '-q', 'author'); f.publish()
  assert.equal((await f.decide(moved)).state, 'cancelled')
  const current = await f.run(); f.config.description = 'changed'; f.configure()
  assert.throws(() => f.decide(current), /变化/)
  const last = await f.run(); f.state.afterWrite = row => { if (row.context === 'bruma/merge') f.toggle(false) }
  assert.equal((await f.decide(last)).state, 'paused'); assert.equal(f.state.merges, 0)
})

test('本机高风险确认不能盖掉 CD-only 上另一条未通过的检查', async t => {
  const f = delivery(t, risk)
  const row = await f.run()
  f.statuses[f.task.head].unshift({ context: 'bruma/check', state: 'failure', description: '未通过' })
  assert.equal((await f.decide(row)).state, 'repair'); assert.equal(f.state.merges, 0)
})

test('旧审查超限必须单独确认，不能靠旧 confirm 成功绕过', async t => {
  const f = delivery(t)
  f.statuses[f.task.head] = [{ context: 'bruma/review', state: 'failure', description: '超限，交给人' }, { context: 'bruma/confirm', state: 'success' }]
  const row = await f.run()
  assert.equal(row.state, 'manual'); assert.match(row.reason, /审查超限/)
  assert.equal((await f.decide(row)).state, 'success'); assert.equal(f.state.merges, 1)
})

test('双开先检查评估，写入合并意图后逐例证据缺失也不能合并', async t => {
  const f = delivery(t, { ci: true })
  f.state.afterWrite = row => { if (row.context === 'bruma/merge') f.statuses[f.task.head] = f.statuses[f.task.head].filter(r => r.context !== evaluatorStatus(item)) }
  const stopped = await f.run()
  assert.equal(stopped.state, 'verify', JSON.stringify(stopped)); assert.equal(f.state.merges, 0); assert.equal(f.state.checks, 3)
  f.state.afterWrite = undefined
  const done = await f.run()
  assert.equal(done.state, 'success', JSON.stringify(done)); assert.equal(f.state.merges, 1)
})

test('双开争议逐项绑定原件；裁决争议不等于批准高风险，重启不自动放行', async t => {
  const f = delivery(t, { ci: true, ...risk })
  assert.equal((await f.run()).state, 'manual'); dispute(f)
  const blocked = await f.run()
  assert.match(blocked.reason, /争议/); assert.match(blocked.decision.testId, /::value$/)
  const gated = await f.decide(blocked)
  assert.equal(gated.state, 'manual', JSON.stringify(gated)); assert.match(gated.reason, /value.mjs/)
  assert.equal(f.state.merges, 0)
  assert.match((await f.run(f.make())).reason, /争议/)
  const done = await f.decide(gated)
  assert.equal(done.state, 'success', JSON.stringify(done)); assert.equal(f.state.merges, 1)
})

test('双开首次失败不进 CD，二次失败独立待裁决，不能用旧通过绕过', async t => {
  const f = delivery(t, { ci: true })
  f.state.answer.files = [{ ...file, content: file.content.replace('value, 2', 'value, 3') }]
  assert.equal((await f.run()).state, 'repair'); assert.equal(f.state.merges, 0)
  f.put('other', 'x'); f.task.head = f.commit('new'); f.publish()
  const twice = await f.run()
  assert.equal(twice.state, 'manual'); assert.match(twice.decision.testId, /::value$/)
  assert.equal((await f.run(f.make())).state, 'manual'); assert.equal(f.state.merges, 0)
  const done = await f.decide(twice)
  assert.equal(done.state, 'success', JSON.stringify(done)); assert.equal(f.state.merges, 1)
})
