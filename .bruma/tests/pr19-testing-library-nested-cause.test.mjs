import test from 'node:test'
import assert from 'node:assert/strict'
import { reportRows, EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'
import { assertionFailure, junitCases } from '../../mac/executor/junit.ts'

test('PR19 does not promote a nested assertion past a Node runtime failure', async () => {
  for (const nested of ['TestingLibraryElementError: Unable to find Save', 'AssertionError [ERR_ASSERTION]: expected true']) {
    const xml = `<testsuite name="node"><testcase classname="test/Dialog.test.mjs" name="opens dialog"><failure type="testCodeFailure" message="Could not initialize dialog">[Error [ERR_TEST_FAILURE]: Could not initialize dialog] {
  failureType: 'testCodeFailure',
  cause: TypeError: Could not initialize dialog
      at setup (test/Dialog.test.mjs:4:9) {
    cause: ${nested}
      at renderDialog (test/Dialog.test.mjs:10:5)
  }
}</failure></testcase></testsuite>`
    const [row] = junitCases(xml)
    assert.equal(assertionFailure(row), false, nested)
    await assert.rejects(reportRows(xml), EvalTestRunError, nested)
  }
})
