import assert from 'node:assert/strict'
import test from 'node:test'
import { reportRows, EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'

test('PR17 Go panic compiler errors and typed exceptions cannot serve as assertion evidence', async () => {
  const examples = [
    ['', 'value_test.go:12: got 1, want 2\npanic: unexpected nil pointer'],
    ['', 'fatal error: concurrent map writes\nvalue_test.go:23: expected a stable result'],
    ['', 'runtime error: index out of range\nError Trace: value_test.go:12'],
    ['', 'value_test.go:12:9: undefined: expected'],
    ['type="TypeError"', 'expected a valid input'],
    ['', 'timeout waiting for service']
  ]
  for (const [attrs, detail] of examples) {
    const xml = `<testsuite><testcase classname="backend/eval/value_test.go" name="TestValue"><failure ${attrs}>${detail}</failure></testcase></testsuite>`
    await assert.rejects(reportRows(xml), error => error instanceof EvalTestRunError && /无法确认断言/.test(error.message), detail)
  }
})
