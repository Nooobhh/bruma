import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workerShip } from '../../mac/executor/cd-plan.mjs'
import { MERGE_STATUS, PUBLISH_STATUS } from '../../mac/executor/evidence.ts'
import { fixture } from '../../test/mac/ci-fixture.mjs'

test('PR30 确认前新增发布记录、版本记录、合并意图或不确定写入均阻止补发', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr30-reconcile-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const f = fixture(t)
  const ship = workerShip({}, { decisionsPath: join(dir, 'decisions.json'), now: () => 1800000000000 })
  assert.equal(typeof ship.checkBackfill, 'function', '补发必须具有独立的实时查证步骤')
  const task = { kind: 'publish', state: 'verify', repo: 'example/demo', branch: 'trunk', merge: 'a'.repeat(40), environment: 'default', revision: f.project.revision }
  const evidence = { pull: { number: 30, head: { sha: 'b'.repeat(40) } }, statuses: new Map(), result: { state: 'verify' } }
  const headStatuses = new Map()
  const commit = { sha: task.merge, parents: [{ sha: 'c'.repeat(40) }], commit: { tree: { sha: 'd'.repeat(40) } }, files: [{ filename: 'src/publish.mjs' }] }
  const remote = { evidence: async () => evidence, cd: () => ({ commit: async () => commit, statusesOf: async sha => { assert.equal(sha, evidence.pull.head.sha); return headStatuses } }) }
  task.backfill = await ship.backfillCandidate(task, f.project, remote, evidence)
  assert.ok(task.backfill, '原始合入应可等待用户确认')
  await ship.checkBackfill(task, f.project, remote)
  for (const context of [PUBLISH_STATUS, 'bruma/version']) {
    for (const state of ['pending', 'success', 'failure', 'error']) {
      evidence.statuses.set(context, { state, description: '已有交付动作' })
      await assert.rejects(() => ship.checkBackfill(task, f.project, remote), `${context} 已存在 ${state} 记录时不能作为首次补发`)
      evidence.statuses.clear()
    }
  }
  headStatuses.set(MERGE_STATUS, { state: 'pending', description: '已有独立合并意图' })
  await assert.rejects(() => ship.checkBackfill(task, f.project, remote), '已有合并意图应进入正常交付对账而非人工补发')
  headStatuses.clear()
  for (const [field, value] of [['uncertain', true], ['sent', { sha: task.merge }], ['succeeded', true]]) {
    await assert.rejects(() => ship.checkBackfill({ ...task, [field]: value }, f.project, remote), `${field} 存在时不能重复交付`)
  }
  evidence.result = { state: 'cancelled' }
  await assert.rejects(() => ship.checkBackfill(task, f.project, remote), '已取消的目标不能沿用之前的确认入口')
  evidence.result = { state: 'verify' }
  await ship.checkBackfill(task, f.project, remote)
})
