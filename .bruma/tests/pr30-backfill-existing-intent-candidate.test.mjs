import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workerShip } from '../../mac/executor/cd-plan.mjs'
import { MERGE_STATUS } from '../../mac/executor/evidence.ts'
import { fixture } from '../../test/mac/ci-fixture.mjs'

test('PR30 已有独立合并意图的 verify 任务不应被标记为可人工补发', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr30-intent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const f = fixture(t)
  const ship = workerShip({}, { decisionsPath: join(dir, 'decisions.json'), now: () => 1800000000000 })
  assert.equal(typeof ship.backfillCandidate, 'function', '需要候选项判定接口')
  const task = { kind: 'publish', state: 'verify', repo: 'example/demo', branch: 'trunk', merge: 'a'.repeat(40), environment: 'default', revision: f.project.revision }
  const pull = { number: 30, head: { sha: 'b'.repeat(40) } }
  const evidence = { pull, statuses: new Map(), result: { state: 'verify', reason: '交付证据需要核对' } }
  const headStatuses = new Map()
  const remote = { cd: () => ({
    commit: async () => ({ sha: task.merge, parents: [{ sha: 'c'.repeat(40) }], commit: { tree: { sha: 'd'.repeat(40) } }, files: [{ filename: 'src/worker.mjs' }] }),
    statusesOf: async sha => { assert.equal(sha, pull.head.sha); return headStatuses }
  }) }
  const manual = await ship.backfillCandidate(task, f.project, remote, evidence)
  assert.ok(manual, '缺少独立合并意图时应提供用户确认入口')
  headStatuses.set(MERGE_STATUS, { state: 'success', description: '已有 Worker 合并意图' })
  const controlled = await ship.backfillCandidate(task, f.project, remote, evidence)
  assert.ok(!controlled, '存在 bruma/merge 的任务即使处于 verify 也不能向用户展示无意图补发入口')
})
