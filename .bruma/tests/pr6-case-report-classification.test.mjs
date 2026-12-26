import test from 'node:test'
import assert from 'node:assert/strict'
import { EvalTestRunError, Unavailable, matchCases } from '../../mac/executor/ci-snapshot.mjs'

test('PR6 JUnit 来源错误、重复和遗漏均归为可自修执行错误', () => {
  const item = { file: 'test/evaluation/value.test.mjs', name: 'value', expect: '返回约定的值' }
  const row = { name: item.name, file: item.file, classname: 'evaluation', state: 'passed', detail: '' }
  const malformed = [
    ['遗漏', []],
    ['来源错误', [{ ...row, file: 'test/unrelated/value.test.mjs' }]],
    ['重复', [row, { ...row }]],
    ['未运行', [{ ...row, state: 'invalid' }]]
  ]
  for (const [reason, rows] of malformed) {
    assert.throws(() => matchCases([item], rows), error => {
      assert.ok(error instanceof EvalTestRunError, reason)
      assert.equal(error instanceof Unavailable, false, reason)
      assert.ok(error.message.includes(item.file), reason)
      assert.ok(error.message.includes(item.name), reason)
      return true
    }, reason)
  }
  const validFailure = { ...row, state: 'failed', detail: 'AssertionError: expected 2, received 1' }
  const result = matchCases([item], [validFailure])
  assert.equal(result.length, 1)
  assert.equal(result[0].state, 'failed')
  assert.equal(result[0].detail, validFailure.detail)
  assert.equal(result[0].id, `${item.file}::${item.name}`)
})
