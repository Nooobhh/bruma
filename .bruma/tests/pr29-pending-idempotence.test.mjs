import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

test('PR29 a pending retry intent does not authorize another retry for the same context', async () => {
  const ci = await import('../../mac/executor/ci-evidence.mjs')
  const { CHECK_STATUS, REVIEW_STATUS } = await import('../../mac/executor/evidence.ts')
  assert.equal(typeof ci.retryableContext, 'function', 'retry eligibility must recognize pending intents')
  const task = { kind: 'pr', number: 29, repo: 'example/demo', head: '4'.repeat(40), base: '5'.repeat(40), revision: '6'.repeat(64) }
  const marker = '#29 ' + createHash('sha256').update([task.head, task.base, task.revision].join('\0')).digest('hex').slice(0, 24)
  for (const context of [CHECK_STATUS, REVIEW_STATUS]) {
    const statuses = new Map([[CHECK_STATUS, { state: 'success', description: `${marker} 检查通过` }]])
    statuses.set(context, { state: context === CHECK_STATUS ? 'failure' : 'error', description: `${marker} 执行失败` })
    assert.equal(ci.retryableContext(task, statuses), context, 'fixture should initially represent a retryable failure')
    statuses.set(context, { state: 'pending', description: `${marker} 手动重试` })
    assert.equal(ci.retryableContext(task, statuses), undefined, `pending ${context} must not permit duplicate retry`)
    assert.equal(statuses.get(context).state, 'pending')
  }
})
