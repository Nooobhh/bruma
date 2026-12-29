import test from 'node:test'
import assert from 'node:assert/strict'
import { reportRows } from '../../mac/executor/ci-snapshot.mjs'

test('PR19 accepts explicit and namespaced Testing Library query failure types', async () => {
  const xml = `<testsuites name="vitest tests"><testsuite name="src/Toolbar.test.tsx" tests="3" failures="3" errors="0">
    <testcase classname="src/Toolbar.test.tsx" name="renders save button"><failure type="TestingLibraryElementError" message="Unable to find an accessible element with the role &quot;button&quot; and name &quot;Save&quot;">Ignored nodes: comments, script, style\n&lt;body&gt;&lt;div /&gt;&lt;/body&gt;</failure></testcase>
    <testcase classname="src/Toolbar.test.tsx" name="renders one cancel button"><failure type="TestingLibraryElementError" message="Found multiple elements with the text: Cancel">Here are the matching elements:\n&lt;button&gt;Cancel&lt;/button&gt;</failure></testcase>
    <testcase classname="src/Toolbar.test.tsx" name="renders status"><failure type="testing.library.dom.TestingLibraryElementError" message="Unable to find an element by: [data-testid=status]"/></testcase>
  </testsuite></testsuites>`
  let rows
  await assert.doesNotReject(async () => { rows = await reportRows(xml) }, 'Explicit and namespaced Testing Library query failures must be accepted as assertions')
  assert.deepEqual(rows.map(({ name, state }) => [name, state]), [
    ['renders save button', 'failed'],
    ['renders one cancel button', 'failed'],
    ['renders status', 'failed'],
  ])
})
