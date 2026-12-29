import test from 'node:test'
import assert from 'node:assert/strict'
import { reportRows } from '../../mac/executor/ci-snapshot.mjs'

test('PR19 accepts a Node testCodeFailure whose first cause is a Testing Library query error', async () => {
  const xml = `<testsuite name="node" tests="1" failures="1">
    <testcase classname="test/Search.test.mjs" name="shows matching result">
      <failure type="testCodeFailure" message="Unable to find an element with the text: Result">[Error [ERR_TEST_FAILURE]: Unable to find an element with the text: Result] {
  code: 'ERR_TEST_FAILURE',
  failureType: 'testCodeFailure',
  cause: TestingLibraryElementError: Unable to find an element with the text: Result
      at Object.getElementError (node_modules/@testing-library/dom/dist/config.js:37:19)
      at TestContext.&lt;anonymous&gt; (test/Search.test.mjs:18:10)
}</failure>
    </testcase>
  </testsuite>`
  let rows
  await assert.doesNotReject(async () => { rows = await reportRows(xml) }, 'A first Node cause of TestingLibraryElementError must establish an assertion failure')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].name, 'shows matching result')
  assert.equal(rows[0].type, 'testCodeFailure')
  assert.equal(rows[0].state, 'failed')
})
