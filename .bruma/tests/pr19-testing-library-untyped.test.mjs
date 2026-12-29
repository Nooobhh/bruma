import test from 'node:test'
import assert from 'node:assert/strict'
import { reportRows } from '../../mac/executor/ci-snapshot.mjs'

test('PR19 recognizes untyped query failures from the leading message or failure body', async () => {
  const xml = `<testsuite name="ProfileForm" tests="2" failures="2">
    <testcase classname="src/ProfileForm.test.tsx" name="has email field"><failure message="TestingLibraryElementError: Unable to find a label with the text of: Email">    at getByLabelText (src/ProfileForm.test.tsx:12:19)</failure></testcase>
    <testcase classname="src/ProfileForm.test.tsx" name="has unique submit action"><failure>TestingLibraryElementError: Found multiple elements with the role &quot;button&quot;\n\nHere are the matching elements:\n&lt;button&gt;Submit&lt;/button&gt;\n    at getByRole (src/ProfileForm.test.tsx:23:15)</failure></testcase>
  </testsuite>`
  let rows
  await assert.doesNotReject(async () => { rows = await reportRows(xml) }, 'Untyped failures beginning with TestingLibraryElementError must be accepted as assertions')
  assert.deepEqual(rows.map(({ name, state }) => [name, state]), [
    ['has email field', 'failed'],
    ['has unique submit action', 'failed'],
  ])
})
