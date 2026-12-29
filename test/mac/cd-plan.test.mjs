import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { delivery } from './cd-fixture.mjs'
import { item, file } from './ci-fixture.mjs'
import { evaluatorStatus } from '../../mac/executor/evidence.ts'

import { deliveryLane } from '../../mac/executor/ci-evidence.mjs'
import { parseLanes } from '../../mac/executor/lanes.ts'

const risk = { lanes: { confirm: ['value.mjs'] } }

test('项目确认路径与额外路径合并去重，只列出命中的模式', () => {
  const rules = parseLanes({ confirm: ['db/**', 'other'] })
  const changes = [{ path: 'db/plan.md', added: 1, deleted: 0 }]
  const route = deliveryLane(rules, changes, ['db/**', 'plan.md'])
  assert.deepEqual(route.risk, ['db/**', 'plan.md'])
  assert.equal(route.lane, 'full')
  assert.equal(deliveryLane(parseLanes({}), changes, ['plan.md']).lane, 'full')
})

test('项目确认路径强制小改动评估，批准前不合并', async t => {
  const f = delivery(t, { ci: true, ...risk })
  const pending = await f.run()
  assert.equal(pending.state, 'manual', JSON.stringify(pending))
  assert.deepEqual([f.state.checks, f.state.models, f.state.merges], [3, 1, 0])
  assert.equal((await f.decide(pending)).state, 'success')
  assert.equal(f.state.merges, 1)
})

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

test('不再使用旧 Codex 审查超限分支：独立路径的未知 review 失败保持停在待修复/人工，不触发旧审查门禁', async t => {
  const f = delivery(t)
  f.statuses[f.task.head] = [{ context: 'bruma/review', state: 'failure', description: '旧审查失败' }]
  const row = await f.run()
  assert.equal(row.state, 'repair')
  assert.equal(f.state.merges, 0)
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

test('双开争议逐项绑定原件；已裁决争议落盘可跨重启恢复，未批准高风险路径仍不放行', async t => {
  const f = delivery(t, { ci: true, ...risk })
  assert.equal((await f.run()).state, 'manual'); dispute(f)
  const blocked = await f.run()
  assert.match(blocked.reason, /争议/); assert.match(blocked.decision.testId, /::value$/)
  assert.equal(blocked.decision.kind, 'dispute'); assert.match(blocked.decision.evidence, /逐例核对/)
  const gated = await f.decide(blocked)
  assert.equal(gated.state, 'manual', JSON.stringify(gated)); assert.match(gated.reason, /value.mjs/)
  assert.equal(f.state.merges, 0)
  // 裁决记录落盘在 Worker 数据目录，按 PR 结构化保存。
  const saved = JSON.parse(readFileSync(join(f.root, 'decisions.json'), 'utf8'))
  assert.equal(saved.version, 1)
  assert.equal(saved.decisions.find(d => d.kind === 'dispute')?.choice, 'approve')
  assert.equal(saved.decisions.find(d => d.kind === 'confirm-path')?.choice, null)
  // 重启后：已批准的争议不丢失，但未批准的高风险路径依然停在 manual，绝不自动合并。
  const restarted = f.make()
  const afterRestart = await f.run(restarted)
  assert.equal(afterRestart.state, 'manual'); assert.match(afterRestart.reason, /value.mjs/)
  assert.equal(f.state.merges, 0)
  const done = await f.decide(afterRestart, 'approve', restarted)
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

test('lanes 分流：纯文档 PR 免检免评估，仍由 Worker 合并且不触发发布', async t => {
  const f = delivery(t, { ci: true, cd: { merge: 'squash', publish: './deploy.sh' }, lanes: { critical: ['core/**'] } })
  // 把 author 分支改成只改 README.md（还原 value.mjs 与 trunk 一致）
  f.g('checkout', 'trunk', '--', 'value.mjs')
  f.put('README.md', '# docs only\n')
  f.task.head = f.commit('docs: update readme')
  f.publish()
  const done = await f.run()
  assert.equal(done.state, 'success', JSON.stringify(done))
  assert.deepEqual([f.state.checks, f.state.models, f.state.merges], [0, 0, 1])
  assert.deepEqual(done.remaining, [])
  assert.equal(f.commands.length, 0)
  assert.equal(f.writes.some(([, r]) => r.context === 'bruma/lane' && r.state === 'success' && r.description.includes('免检，免评估')), true)
})

test('lanes 分流：旧全局确认路径不影响项目小改动免评估，由 Worker 合并并在重启后完成 CD 发布', async t => {
  const f = delivery(t, { ci: true, confirmPaths: ['value.mjs'], cd: { merge: 'squash', publish: './deploy.sh' }, lanes: { critical: ['core/**'], small: { lines: 30, files: 3 } } })
  f.state.shell = async () => ({ code: 0, output: 'deployed' })
  const merged = await f.run()
  assert.equal(merged.state, 'success', JSON.stringify(merged))
  assert.deepEqual([f.state.checks, f.state.models, f.state.merges], [1, 0, 1])
  assert.equal(f.writes.some(([, r]) => r.context === 'bruma/lane' && r.state === 'success' && r.description.includes('直通，免评估')), true)
  // 重启新的 Worker 实例执行 CD 扫描与发布：重验合入提交确属 direct 且有普通检查记录，无需评估原件。
  const published = await f.scan(f.make())
  assert.equal(published?.state, 'success', JSON.stringify(published))
  assert.deepEqual(f.commands, ['./deploy.sh'])
  assert.equal(f.state.models, 0)
})

test('lanes 分流：超阈值改动与完整流程标签强制进入单模型评估，不免评估', async t => {
  // 超过默认 30 行阈值
  const big = delivery(t, { ci: true, lanes: { critical: ['core/**'], small: { lines: 5, files: 3 } } })
  big.put('extra.mjs', Array.from({ length: 10 }, (_, i) => `export const x${i} = ${i}`).join('\n') + '\n')
  big.task.head = big.commit('feat: exceed small threshold')
  big.publish()
  const bigDone = await big.run()
  assert.equal(bigDone.state, 'success', JSON.stringify(bigDone))
  assert.deepEqual([big.state.checks, big.state.models, big.state.merges], [3, 1, 1])

  // 小改动贴了“完整流程”标签 -> 强制完整评估
  const labelled = delivery(t, { ci: true, lanes: { critical: ['core/**'], small: { lines: 30, files: 3 } } })
  labelled.state.labels = [{ name: '完整流程' }]
  const labelledDone = await labelled.run()
  assert.equal(labelledDone.state, 'success', JSON.stringify(labelledDone))
  assert.deepEqual([labelled.state.checks, labelled.state.models, labelled.state.merges], [3, 1, 1])
})
