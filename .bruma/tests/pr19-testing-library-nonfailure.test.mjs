import test from 'node:test'
import assert from 'node:assert/strict'
import { reportRows, EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'
import { assertionFailure, junitCases } from '../../mac/executor/junit.ts'

test('PR19 rejects error and skipped JUnit records even when their diagnostics identify an assertion', async () => {
  for (const tag of ['error', 'skipped']) {
    for (const diagnostic of [
      'type="TestingLibraryElementError" message="Unable to find an element with the text: Save"',
      'message="TestingLibraryElementError: Found multiple elements with the text: Save"',
      'type="AssertionError" message="expected a mounted component"',
    ]) {
      const result = `<${tag} ${diagnostic}/>`
      const xml = `<testsuite name="Page"><testcase classname="src/Page.test.tsx" name="renders page">${result}</testcase></testsuite>`
      const [row] = junitCases(xml)
      assert.equal(assertionFailure(row), false, result)
      await assert.rejects(reportRows(xml), EvalTestRunError, result)
    }
  }
})
