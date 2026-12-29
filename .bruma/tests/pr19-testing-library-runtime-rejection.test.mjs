import test from 'node:test'
import assert from 'node:assert/strict'
import { reportRows, EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'
import { assertionFailure, junitCases } from '../../mac/executor/junit.ts'

test('PR19 rejects runtime errors and incidental Testing Library error text', async () => {
  const failures = [
    '<failure type="TypeError" message="TestingLibraryElementError: Unable to find Save">at render (src/App.test.tsx:8:3)</failure>',
    '<failure type="ReferenceError" message="document is not defined">TestingLibraryElementError: Unable to find Save</failure>',
    '<failure type="Error" message="TestingLibraryElementError: Found multiple elements"/>',
    '<failure type="dom.NotTestingLibraryElementError" message="Unable to find Save"/>',
    '<failure type="dom.TestingLibraryElementErrorWrapper" message="Unable to find Save"/>',
    '<failure message="TypeError: Cannot read properties of undefined">TestingLibraryElementError: Unable to find Save</failure>',
    '<failure>ReferenceError: document is not defined\n    at TestingLibraryElementError (src/helpers.ts:12:7)</failure>',
    '<failure>Error: failed to initialize DOM\nTestingLibraryElementError: Unable to find Save</failure>',
    '<failure message="TestingLibraryElementErrorWrapper: render failed"/>',
    '<failure message="Unable to find an element with the text: Save"/>',
  ]
  for (const failure of failures) {
    const xml = `<testsuite name="App"><testcase classname="src/App.test.tsx" name="renders save">${failure}</testcase></testsuite>`
    const [row] = junitCases(xml)
    assert.equal(row.state, 'failed', failure)
    assert.equal(assertionFailure(row), false, failure)
    await assert.rejects(reportRows(xml), EvalTestRunError, failure)
  }
})
