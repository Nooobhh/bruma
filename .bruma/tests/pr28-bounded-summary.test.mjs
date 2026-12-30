import assert from 'node:assert/strict'
import test from 'node:test'
import { evidenceIO } from '../../mac/executor/ci-evidence.mjs'

test('pr28 retains failed stage and exit code when many distinct tests fail', async () => {
  const task = { number: 28, head: 'a'.repeat(40), base: 'b'.repeat(40), revision: 'c'.repeat(64) }
  const bodies = []
  const remote = {
    async *comments() {},
    async comment(body) { bodies.push(body) }
  }
  const io = evidenceIO({ task, remote, evidence: { statuses: new Map() }, write: async operation => operation() })
  assert.equal(typeof io.checkFailure, 'function', 'failed checks need a bounded public report')
  const titles = Array.from({ length: 15 }, (_, i) => `not ok ${i + 1} - checkout case ${i + 1}`)
  await io.checkFailure({
    task,
    check: ['lint', 'test'],
    reason: '测试失败，复现：boxci run lint test',
    summary: [...titles, 'test 第 3 步失败（退出码 7）'],
    log: '<executor.json 所在目录>/check-logs/attempt.run.log'
  })
  assert.equal(bodies.length, 1)
  const body = bodies[0]
  assert.match(body, /not ok 1 - checkout case 1/)
  assert.match(body, /test 第 3 步失败（退出码 7）/, 'summary truncation must not discard the only failed-step diagnostic')
  assert.match(body, /boxci run lint test/)
  assert.match(body, /check-logs\/attempt\.run\.log/)
})
