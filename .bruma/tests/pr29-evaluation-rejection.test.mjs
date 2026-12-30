import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

test('PR29 assertion rejection and pending evaluation cannot be treated as execution errors', async () => {
  const ci = await import('../../mac/executor/ci-evidence.mjs')
  const { CHECK_STATUS, REVIEW_STATUS } = await import('../../mac/executor/evidence.ts')
  assert.equal(typeof ci.retryableContext, 'function', 'retry classification must distinguish execution errors from verdicts')
  const task = { kind: 'pr', repo: 'example/demo', number: 29, head: 'a'.repeat(40), base: 'b'.repeat(40), revision: 'c'.repeat(64) }
  const digest = createHash('sha256').update([task.head, task.base, task.revision].join('\0')).digest('hex').slice(0, 24)
  const marker = `#29 ${digest}`
  for (const [state, reason] of [['failure', '评估未过'], ['pending', '等待争议裁决'], ['success', '评估通过']]) {
    const statuses = new Map([[CHECK_STATUS, { state: 'success', description: `${marker} 检查通过` }], [REVIEW_STATUS, { state, description: `${marker} ${reason}` }]])
    const before = structuredClone(statuses)
    assert.equal(ci.retryableContext(task, statuses), undefined, `${reason} must not qualify for retry`)
    assert.deepEqual(statuses, before, 'checking eligibility must preserve existing evidence')
  }
})
