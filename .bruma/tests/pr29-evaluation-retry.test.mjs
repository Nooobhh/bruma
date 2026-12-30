import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

test('PR29 evaluation execution error requires a matching successful ordinary check', async () => {
  const ci = await import('../../mac/executor/ci-evidence.mjs')
  const { CHECK_STATUS, REVIEW_STATUS } = await import('../../mac/executor/evidence.ts')
  assert.equal(typeof ci.retryableContext, 'function', 'evaluation retry eligibility must be available')
  const task = { kind: 'pr', repo: 'example/demo', number: 29, head: '1'.repeat(40), base: '2'.repeat(40), revision: '3'.repeat(64) }
  const hash = value => createHash('sha256').update(value).digest('hex')
  const marker = '#29 ' + hash([task.head, task.base, task.revision].join('\0')).slice(0, 24)
  const binding = hash('refs/bruma/eval/29').slice(0, 12)
  const check = { state: 'success', description: `${marker} 检查通过` }
  const review = { state: 'error', description: `${marker} ${binding} 评估执行错误` }
  const statuses = new Map([[CHECK_STATUS, check], [REVIEW_STATUS, review]])
  assert.equal(ci.retryableContext(task, statuses), REVIEW_STATUS, 'recoverable evaluation error should select the review context')
  statuses.delete(CHECK_STATUS)
  assert.equal(ci.retryableContext(task, statuses), undefined, 'missing check evidence must not permit evaluation retry')
  statuses.set(CHECK_STATUS, { ...check, state: 'pending' })
  assert.equal(ci.retryableContext(task, statuses), undefined, 'unfinished checks must not permit evaluation retry')
  statuses.set(CHECK_STATUS, { ...check, description: '#29 ' + '0'.repeat(24) + ' 检查通过' })
  assert.equal(ci.retryableContext(task, statuses), undefined, 'a successful check from a different snapshot is insufficient')
  statuses.set(CHECK_STATUS, check)
  statuses.set(REVIEW_STATUS, { ...review, description: '#29 ' + '0'.repeat(24) + ' 评估执行错误' })
  assert.equal(ci.retryableContext(task, statuses), undefined, 'a stale evaluation error must not be retried')
})
