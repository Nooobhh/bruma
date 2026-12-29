import assert from 'node:assert/strict'
import test from 'node:test'
import { reportRows, matchCases, EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'
import { junitResults } from '../../mac/executor/junit.ts'

test('PR17 empty evaluation reports explain the missing case without accepting empty CI results', async () => {
  const xml = '<testsuites><testsuite name="eval" tests="0"/></testsuites>'
  let rows
  await assert.doesNotReject(async () => {
    rows = await reportRows(xml)
  }, 'empty evaluation reports must reach case matching instead of failing during parsing')
  assert.deepEqual(rows, [])
  assert.throws(() => matchCases([{ file: 'eval/empty_test.go', name: 'TestEmpty' }], rows), error => {
    assert.ok(error instanceof EvalTestRunError)
    assert.match(error.message, /eval\/empty_test\.go::TestEmpty/)
    assert.match(error.message, /报告实际用例：空/)
    return true
  })
  assert.throws(() => junitResults(xml), /no testcase/)
})
