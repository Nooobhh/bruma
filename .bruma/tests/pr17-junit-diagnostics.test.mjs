import assert from 'node:assert/strict'
import test from 'node:test'
import { reportRows, matchCases, EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'

test('PR17 JUnit mismatch reports the first five actual sources and names', async () => {
  const expected = { file: 'eval/value_test.go', name: 'TestValue' }
  const xml = '<testsuite>' + Array.from({ length: 7 }, (_, i) => {
    const source = i === 1 ? 'classname="pkg/Fallback"' : `file="eval/actual${i}_test.go" classname="ignored${i}"`
    return `<testcase ${source} name="TestActual${i}"/>`
  }).join('') + '</testsuite>'
  const rows = await reportRows(xml)
  assert.throws(() => matchCases([expected], rows), error => {
    assert.ok(error instanceof EvalTestRunError)
    assert.match(error.message, /eval\/value_test\.go::TestValue/)
    const actual = ['eval/actual0_test.go::TestActual0', 'pkg/Fallback::TestActual1', 'eval/actual2_test.go::TestActual2', 'eval/actual3_test.go::TestActual3', 'eval/actual4_test.go::TestActual4']
    let previous = -1
    for (const entry of actual) {
      const index = error.message.indexOf(entry)
      assert.ok(index > previous, `missing or out-of-order diagnostic: ${entry}`)
      previous = index
    }
    assert.doesNotMatch(error.message, /TestActual[56]|ignored0/)
    return true
  })
})
