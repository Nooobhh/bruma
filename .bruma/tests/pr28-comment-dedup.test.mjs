import assert from 'node:assert/strict'
import test from 'node:test'
import { evidenceIO } from '../../mac/executor/ci-evidence.mjs'

test('pr28 publishes one check failure comment per head base and configuration revision', async () => {
  const comments = [{ body: 'Existing unrelated PR discussion' }]
  const remote = {
    async *comments() { yield* comments },
    async comment(body) { comments.push({ body }) }
  }
  const task = { number: 28, head: 'a'.repeat(40), base: 'b'.repeat(40), revision: 'c'.repeat(64) }
  const io = evidenceIO({ task, remote, evidence: { statuses: new Map() }, write: async operation => operation() })
  assert.equal(typeof io.checkFailure, 'function', 'failed checks must publish a PR comment')
  const publish = source => io.checkFailure({
    task: source,
    check: ['lint', 'test'],
    reason: '测试失败，复现：boxci run lint test',
    summary: ['not ok 1 - rejects invalid input', 'not ok 1 - rejects invalid input', 'test 第 2 步失败（退出码 1）'],
    log: '<executor.json 所在目录>/check-logs/attempt.run.log'
  })
  await publish(task)
  await publish({ ...task })
  assert.equal(comments.length, 2, 'retrying an identical snapshot must not repeat the comment')
  const body = comments[1].body
  assert.match(body, /^<!-- bruma:check -->\n/)
  assert.equal(body.split('not ok 1 - rejects invalid input').length - 1, 1, 'repeated titles must be collapsed')
  assert.match(body, /boxci run lint test/)
  assert.match(body, /退出码 1/)
  assert.match(body, /check-logs\/attempt\.run\.log/)
  await publish({ ...task, base: 'd'.repeat(40) })
  await publish({ ...task, revision: 'e'.repeat(64) })
  await publish({ ...task, head: 'f'.repeat(40) })
  assert.equal(comments.length, 5, 'a changed base, configuration, or head must allow fresh failure evidence')
})
