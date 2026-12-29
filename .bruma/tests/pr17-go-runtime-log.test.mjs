import assert from 'node:assert/strict'
import test from 'node:test'
import { reportRows, EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'

test('PR17 Go source locations on infrastructure failures are not assertion evidence', async () => {
  const details = [
    'value_test.go:17: dial tcp 127.0.0.1:5432: connect: connection refused',
    'value_test.go:21: open testdata/settings.json: no such file or directory',
    'value_test.go:29: context deadline exceeded'
  ]
  for (const detail of details) {
    const xml = `<testsuite><testcase file="eval/value_test.go" name="TestValue"><failure message="Failed">${detail}</failure></testcase></testsuite>`
    await assert.rejects(reportRows(xml), error => error instanceof EvalTestRunError && /无法确认断言/.test(error.message), detail)
  }
})
