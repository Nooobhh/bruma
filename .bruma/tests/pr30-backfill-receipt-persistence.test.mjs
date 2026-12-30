import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decisions, fingerprint } from '../../mac/executor/local-decision.mjs'

test('PR30 本机补发确认在 Worker 重启后仍只授权原始交付目标', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr30-receipt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'decisions.json')
  const clock = () => 1800000000000
  const target = ['backfill', 'example/demo', 'trunk', 'a'.repeat(40), 'default', 'b'.repeat(64), 30, 'c'.repeat(40)]
  const binding = fingerprint(target)
  const store = decisions(clock, path)
  assert.equal(typeof store.confirmBackfill, 'function', '本机裁决存储应支持明确的补发确认')
  assert.equal(store.backfill(binding), undefined, '用户确认前不能存在授权')
  store.confirmBackfill({ repo: target[1], branch: target[2], merge: target[3], environment: target[4], revision: target[5], number: target[6], backfill: binding })
  const restarted = decisions(clock, path)
  const receipt = restarted.backfill(binding)
  assert.ok(receipt, '重启后应能读取已落盘的确认')
  assert.equal(receipt.kind, 'backfill')
  assert.equal(receipt.choice, 'approve')
  assert.equal(receipt.binding, binding)
  assert.equal(receipt.repo, target[1])
  assert.equal(receipt.branch, target[2])
  assert.equal(receipt.merge, target[3])
  assert.equal(receipt.environment, target[4])
  assert.equal(receipt.revision, target[5])
  assert.equal(receipt.number, target[6])
  for (const [index, replacement] of [[1, 'other/demo'], [2, 'main'], [3, 'd'.repeat(40)], [4, 'staging'], [5, 'e'.repeat(64)], [6, 31], [7, 'f'.repeat(40)]]) {
    const changed = [...target]
    changed[index] = replacement
    assert.equal(restarted.backfill(fingerprint(changed)), undefined, `第 ${index} 个目标字段变化后不能沿用旧确认`)
  }
})
