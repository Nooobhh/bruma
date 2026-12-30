import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decisions, fingerprint } from '../../mac/executor/local-decision.mjs'

test('PR30 补发确认不能重复提交且过期后不能在重启时恢复授权', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr30-expiry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'decisions.json')
  let now = 1800000000000
  const clock = () => now
  const task = { repo: 'example/demo', branch: 'trunk', merge: 'a'.repeat(40), environment: 'default', revision: 'b'.repeat(64), number: 30 }
  task.backfill = fingerprint(['backfill', task.repo, task.branch, task.merge, task.environment, task.revision, task.number, 'c'.repeat(40)])
  const store = decisions(clock, path)
  assert.equal(typeof store.confirmBackfill, 'function', '需要本机补发确认接口')
  store.confirmBackfill(task)
  const original = store.backfill(task.backfill)
  assert.ok(original?.id, '首次明确确认应产生独立凭据')
  now += 60_000
  assert.throws(() => store.confirmBackfill(task), '重复点击不得续期或替换有效凭据')
  assert.equal(store.backfill(task.backfill).id, original.id)
  assert.equal(store.backfill(task.backfill).expires, original.expires)
  assert.ok(Number.isFinite(original.expires) && original.expires > now, '授权必须具有有效的到期时间')
  now = original.expires - 1
  assert.equal(decisions(clock, path).backfill(task.backfill)?.id, original.id)
  now += 1
  assert.equal(store.backfill(task.backfill), undefined, '到期时在途 Worker 不得继续使用授权')
  const restarted = decisions(clock, path)
  assert.equal(restarted.backfill(task.backfill), undefined, '重启不得使过期确认重新生效')
  restarted.confirmBackfill(task)
  assert.notEqual(restarted.backfill(task.backfill)?.id, original.id, '重新明确确认应生成新凭据')
})
