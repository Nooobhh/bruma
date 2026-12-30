import assert from 'node:assert/strict'
import test from 'node:test'
import { evidenceIO } from '../../mac/executor/ci-evidence.mjs'

test('pr28 includes the reproduction command only once in the published failure report', async () => {
  const task = { number: 28, head: 'a'.repeat(40), base: 'b'.repeat(40), revision: 'c'.repeat(64) }
  const bodies = []
  const remote = {
    async *comments() {},
    async comment(body) { bodies.push(body) }
  }
  const io = evidenceIO({ task, remote, evidence: { statuses: new Map() }, write: async operation => operation() })
  assert.equal(typeof io.checkFailure, 'function', 'failed checks must publish a reproduction command')
  const command = 'boxci run lint test'
  await io.checkFailure({
    task,
    check: ['lint', 'test'],
    reason: `测试失败，复现：${command}`,
    summary: ['not ok 1 - invalid quantity', 'test 第 1 步失败（退出码 1）']
  })
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].split(command).length - 1, 1, 'the status-compatible reason already contains the reproduction command; the comment must not repeat it')
})
