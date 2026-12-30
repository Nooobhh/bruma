import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

test('PR29 unrelated or incomplete status descriptions cannot authorize a manual retry', async () => {
  const ci = await import('../../mac/executor/ci-evidence.mjs')
  const { CHECK_STATUS, REVIEW_STATUS } = await import('../../mac/executor/evidence.ts')
  assert.equal(typeof ci.retryableContext, 'function', 'retry eligibility must validate the CI evidence identity')
  const task = { kind: 'pr', repo: 'example/demo', number: 29, head: '7'.repeat(40), base: '8'.repeat(40), revision: '9'.repeat(64) }
  const marker = '#29 ' + createHash('sha256').update([task.head, task.base, task.revision].join('\0')).digest('hex').slice(0, 24)
  for (const description of [undefined, null, '', '检查失败', marker, marker + '0 检查失败', 'other ' + marker + ' 检查失败']) {
    const statuses = new Map([[CHECK_STATUS, { state: 'failure', description }]])
    assert.equal(ci.retryableContext(task, statuses), undefined, `unbound check status: ${String(description)}`)
    statuses.set(CHECK_STATUS, { state: 'success', description: `${marker} 检查通过` })
    statuses.set(REVIEW_STATUS, { state: 'error', description })
    assert.equal(ci.retryableContext(task, statuses), undefined, `unbound evaluation status: ${String(description)}`)
  }
  assert.equal(ci.retryableContext(task, new Map([['external/check', { state: 'failure', description: `${marker} 检查失败` }]])), undefined)
})
