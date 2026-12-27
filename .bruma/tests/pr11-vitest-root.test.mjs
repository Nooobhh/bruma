import test from 'node:test'
import assert from 'node:assert/strict'
import { matchCases } from '../../mac/executor/ci-snapshot.mjs'
import { junitCases } from '../../mac/executor/junit.ts'

test('pr11 Vitest nested case resolves relative to runner root', async () => {
  const { reportRows } = await import('../../mac/executor/ci-snapshot.mjs')
  const xml = `<testsuites name="vitest tests" tests="1" failures="0" errors="0"><testsuite name=".bruma/tests/pr11-cart.test.js"><testcase classname=".bruma/tests/pr11-cart.test.js" name="cart &gt; totals &gt; applies discount" time="0.003"/></testsuite></testsuites>`
  const rows = reportRows ? await reportRows(xml, 'cd web && vitest run --reporter=junit .bruma/tests') : junitCases(xml)
  const selected = { file: 'web/.bruma/tests/pr11-cart.test.js', name: 'cart > totals > applies discount' }
  let result
  assert.doesNotThrow(() => { result = matchCases([selected], rows) }, 'The nested Vitest case must resolve relative to web')
  assert.equal(result.length, 1)
  assert.equal(result[0].state, 'passed')
  assert.equal(result[0].file, selected.file)
  assert.throws(() => matchCases([{ ...selected, file: '.bruma/tests/pr11-cart.test.js' }], rows))
  assert.throws(() => matchCases([{ ...selected, file: 'admin/.bruma/tests/pr11-cart.test.js' }], rows))
})
