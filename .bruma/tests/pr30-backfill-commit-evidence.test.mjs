import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workerShip } from '../../mac/executor/cd-plan.mjs'
import { fixture } from '../../test/mac/ci-fixture.mjs'

test('PR30 合入证据缺失、提交不符或没有可证明的代码改动时不得补发', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr30-evidence-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const f = fixture(t)
  const ship = workerShip({}, { decisionsPath: join(dir, 'decisions.json'), now: () => 1800000000000 })
  assert.equal(typeof ship.backfillCandidate, 'function', '需要检查合入内容后才可提供补发入口')
  const task = { kind: 'publish', state: 'verify', repo: 'example/demo', branch: 'trunk', merge: 'a'.repeat(40), environment: 'default', revision: f.project.revision }
  const pull = { number: 30, head: { sha: 'b'.repeat(40) } }
  const evidence = { statuses: new Map(), pull, result: { state: 'verify' } }
  const original = { sha: task.merge, parents: [{ sha: 'c'.repeat(40) }], commit: { tree: { sha: 'd'.repeat(40) } }, files: [{ filename: 'src/worker.mjs' }] }
  let commit = original
  const remote = { evidence: async () => evidence, cd: () => ({ commit: async () => commit, statusesOf: async () => new Map() }) }
  task.backfill = await ship.backfillCandidate(task, f.project, remote, evidence)
  assert.ok(task.backfill, '完整代码合入应可生成候选项')
  for (const [reason, patch] of [['合入 SHA 不符', { sha: 'e'.repeat(40) }], ['缺少父提交', { parents: [] }], ['缺少树对象', { commit: {} }], ['文件列表缺失', { files: undefined }], ['文件列表为空', { files: [] }], ['文件名缺失', { files: [{}] }]]) {
    commit = { ...original, ...patch }
    assert.ok(!await ship.backfillCandidate(task, f.project, remote, evidence), `${reason} 时不能展示补发入口`)
    await assert.rejects(() => ship.checkBackfill(task, f.project, remote), `${reason} 时不能接受已展示的旧目标`)
  }
  commit = original
  for (const invalid of [undefined, { ...pull, number: '30' }, { ...pull, head: { sha: 'abcd1234' } }]) {
    evidence.pull = invalid
    assert.ok(!await ship.backfillCandidate(task, f.project, remote, evidence), '缺少有效 PR 或完整 head 时不得生成候选项')
    await assert.rejects(() => ship.checkBackfill(task, f.project, remote))
  }
  evidence.pull = pull
  await ship.checkBackfill(task, f.project, remote)
})
