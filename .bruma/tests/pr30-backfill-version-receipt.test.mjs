import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decisions, fingerprint } from '../../mac/executor/local-decision.mjs'

test('PR30 切版后持久化版本 SHA 不得覆盖其他补发凭据或延长原授权', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr30-version-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'decisions.json')
  let now = 1800000000000
  const clock = () => now
  const makeTask = (repo, number, merge) => {
    const task = { repo, number, merge, branch: 'trunk', environment: 'default', revision: 'b'.repeat(64) }
    task.backfill = fingerprint(['backfill', repo, task.branch, merge, task.environment, task.revision, number, 'c'.repeat(40)])
    return task
  }
  const first = makeTask('example/demo', 30, 'a'.repeat(40))
  const second = makeTask('example/other', 31, 'd'.repeat(40))
  const store = decisions(clock, path)
  assert.equal(typeof store.confirmBackfill, 'function', '需要本机补发凭据')
  store.confirmBackfill(first)
  store.confirmBackfill(second)
  const before = store.backfill(first.backfill)
  const other = store.backfill(second.backfill)
  assert.ok(before && other)
  const versionSha = 'e'.repeat(40)
  now += 120_000
  store.saveBackfill({ ...before, versionSha })
  const restarted = decisions(clock, path)
  const restored = restarted.backfill(first.backfill)
  assert.equal(restored?.versionSha, versionSha, '切版后重启仍应知道本轮生成的唯一版本提交')
  assert.equal(restored.merge, first.merge, '版本 SHA 不能替换原合入 SHA')
  assert.equal(restored.id, before.id)
  assert.equal(restored.expires, before.expires)
  assert.equal(restored.decidedAt, before.decidedAt)
  assert.deepEqual(restarted.backfill(second.backfill), other, '更新一个项目的版本目标不能改变另一项目的授权')
  const versionAsMerge = fingerprint(['backfill', first.repo, first.branch, versionSha, first.environment, first.revision, first.number, 'c'.repeat(40)])
  assert.equal(restarted.backfill(versionAsMerge), undefined, '版本提交本身不是一次新的人工合入确认')
})
