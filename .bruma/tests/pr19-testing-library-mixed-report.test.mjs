import test from 'node:test'
import assert from 'node:assert/strict'
import { reportRows, EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'

test('PR19 preserves ordinary assertion and pass results alongside a query failure without masking runtime errors', async () => {
  const suite = extra => `<testsuites><testsuite name="Checkout">
    <testcase classname="src/Checkout.test.tsx" name="loads cart"/>
    <testcase classname="src/Checkout.test.tsx" name="calculates total"><failure type="AssertionError" message="expected 10 to equal 12"/></testcase>
    <testcase classname="src/Checkout.test.tsx" name="displays total"><failure type="TestingLibraryElementError" message="Unable to find an element with the text: Total"/></testcase>
    ${extra}
  </testsuite></testsuites>`
  let rows
  await assert.doesNotReject(async () => { rows = await reportRows(suite('')) }, 'A mixed report containing a pass and both recognized assertion types must be accepted')
  assert.deepEqual(rows.map(({ name, state }) => [name, state]), [
    ['loads cart', 'passed'],
    ['calculates total', 'failed'],
    ['displays total', 'failed'],
  ])
  const runtime = '<testcase classname="src/Checkout.test.tsx" name="submits order"><failure type="TypeError" message="Cannot read properties of undefined"/></testcase>'
  await assert.rejects(reportRows(suite(runtime)), EvalTestRunError)
})
