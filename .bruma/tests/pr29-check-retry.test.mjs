import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

test('PR29 ordinary check failure is retryable only for the matching CI snapshot', async () => {
  const ci = await import('../../mac/executor/ci-evidence.mjs')
  const { CHECK_STATUS } = await import('../../mac/executor/evidence.ts')
  assert.equal(typeof ci.retryableContext, 'function', 'CI evidence must expose retry eligibility')
  const task = { kind: 'pr', repo: 'example/demo', number: 29, head: 'a'.repeat(40), base: 'b'.repeat(40), revision: 'c'.repeat(64) }
  const digest = createHash('sha256').update([task.head, task.base, task.revision].join('\0')).digest('hex').slice(0, 24)
  const statuses = new Map([[CHECK_STATUS, { state: 'failure', description: `#29 ${digest} 检查失败` }]])
  assert.equal(ci.retryableContext(task, statuses), CHECK_STATUS, 'matching check failure should be retryable')
  for (const change of [{ head: 'd'.repeat(40) }, { base: 'e'.repeat(40) }, { revision: 'f'.repeat(64) }, { number: 30 }]) {
    assert.equal(ci.retryableContext({ ...task, ...change }, statuses), undefined, `stale evidence must not authorize retry: ${JSON.stringify(change)}`)
  }
  for (const state of ['success', 'pending', 'error']) {
    const changed = new Map([[CHECK_STATUS, { ...statuses.get(CHECK_STATUS), state }]])
    assert.equal(ci.retryableContext(task, changed), undefined, `check ${state} is not an ordinary check failure`)
  }
})
