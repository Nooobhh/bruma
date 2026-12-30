import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workerShip } from '../../mac/executor/cd-plan.mjs'
import { fixture } from '../../test/mac/ci-fixture.mjs'

test('PR30 用户看到候选项后任一交付目标字段改变都必须拒绝旧确认', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr30-target-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const f = fixture(t)
  const ship = workerShip({}, { decisionsPath: join(dir, 'decisions.json'), now: () => 1800000000000 })
  assert.equal(typeof ship.backfillCandidate, 'function', '交付计划应提供手动合入候选项')
  assert.equal(typeof ship.checkBackfill, 'function', '确认前必须重新查证目标')
  const task = { kind: 'publish', state: 'verify', repo: 'example/demo', branch: 'trunk', merge: 'a'.repeat(40), environment: 'default', revision: f.project.revision }
  const pull = { number: 30, head: { sha: 'b'.repeat(40) } }
  const evidence = { statuses: new Map(), pull, result: { state: 'verify' } }
  const remote = {
    evidence: async () => evidence,
    cd: current => ({
      commit: async () => ({ sha: current.merge, parents: [{ sha: 'c'.repeat(40) }], commit: { tree: { sha: 'd'.repeat(40) } }, files: [{ filename: 'src/worker.mjs' }] }),
      statusesOf: async () => new Map()
    })
  }
  const binding = await ship.backfillCandidate(task, f.project, remote, evidence)
  assert.ok(binding, '无发布记录的有效代码合入应生成可确认目标')
  task.backfill = binding
  await ship.checkBackfill(task, f.project, remote)
  for (const [field, value] of [['repo', 'other/demo'], ['branch', 'main'], ['merge', 'e'.repeat(40)], ['environment', 'staging'], ['revision', 'changed-revision']]) {
    const changed = { ...task, [field]: value }
    await assert.rejects(() => ship.checkBackfill(changed, f.project, remote), `目标 ${field} 改变后不应接受旧绑定`)
  }
  evidence.pull = { ...pull, number: 31 }
  await assert.rejects(() => ship.checkBackfill(task, f.project, remote), '关联 PR 变化时旧确认无效')
  evidence.pull = { ...pull, head: { sha: 'f'.repeat(40) } }
  await assert.rejects(() => ship.checkBackfill(task, f.project, remote), 'PR head 变化时旧确认无效')
  evidence.pull = pull
  await ship.checkBackfill(task, f.project, remote)
})
