import test from 'node:test'
import assert from 'node:assert/strict'
import { reportRows, EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'
import { assertionFailure, junitCases } from '../../mac/executor/junit.ts'

test('PR19 rejects a multiline first Node runtime cause before a nested query error', async () => {
  const xml = `<testsuite name="node"><testcase classname="test/Editor.test.mjs" name="mounts editor"><failure type="testCodeFailure" message="Editor setup failed">[Error [ERR_TEST_FAILURE]: Editor setup failed] {
  failureType: 'testCodeFailure',
  cause:
    TypeError: Editor setup failed
        at createEditor (test/Editor.test.mjs:11:7) {
      cause: TestingLibraryElementError: Unable to find an element with the text: Edit
          at findEditor (test/Editor.test.mjs:6:5)
    }
}</failure></testcase></testsuite>`
  const [row] = junitCases(xml)
  assert.equal(assertionFailure(row), false, 'A line break after the first cause label must not make the nested query error authoritative')
  await assert.rejects(reportRows(xml), EvalTestRunError)
})
