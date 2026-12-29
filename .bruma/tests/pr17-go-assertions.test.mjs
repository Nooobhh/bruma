import assert from 'node:assert/strict'
import test from 'node:test'
import { reportRows, matchCases } from '../../mac/executor/ci-snapshot.mjs'

test('PR17 Go testing and testify assertion failures remain attributable to their test', async () => {
  const file = 'backend/eval/value_test.go'
  const examples = [
    ['TestNative', '', 'value_test.go:18: got 3, want 7'],
    ['TestExpected', 'type="Failure"', 'expected 7, received 3'],
    ['TestTestify', 'type="Failed"', 'Error Trace: /work/backend/eval/value_test.go:25\nError: Not equal:\nexpected: 7\nactual: 3'],
    ['TestRequire', '', 'require.NoError failed'],
    ['TestAssert', '', 'assert.Equal failed']
  ]
  for (const [name, attrs, detail] of examples) {
    const xml = `<testsuite><testcase file="${file}" classname="example.org/app/eval" name="${name}"><failure message="Failed" ${attrs}>${detail}</failure></testcase></testsuite>`
    let rows
    await assert.doesNotReject(async () => {
      rows = await reportRows(xml)
    }, `${name} must be recognized as an assertion failure`)
    assert.equal(rows.length, 1, name)
    assert.equal(matchCases([{ file, name }], rows)[0].state, 'failed', name)
  }
})
