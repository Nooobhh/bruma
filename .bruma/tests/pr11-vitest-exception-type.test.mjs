import test from 'node:test'
import assert from 'node:assert/strict'
import { EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'

test('pr11 Vitest failure type takes precedence over matcher names in stack traces', async () => {
  const { reportRows } = await import('../../mac/executor/ci-snapshot.mjs')
  assert.equal(typeof reportRows, 'function', 'JUnit validation must be available')
  const report = (type, message) => `<testsuites name="vitest tests"><testsuite name="tests/pr11-rate.test.ts" errors="0" failures="1"><testcase classname="tests/pr11-rate.test.ts" name="rates &gt; converts currency"><failure type="${type}" message="${message}"><![CDATA[${type}: ${message}\n  at convert (src/rate.ts:3:8)\n  expect(convert()).toEqual(2)]]></failure></testcase></testsuite></testsuites>`
  for (const type of ['TypeError', 'ReferenceError', 'RangeError']) {
    await assert.rejects(reportRows(report(type, 'invalid conversion')), error => {
      assert.ok(error instanceof EvalTestRunError)
      assert.equal(error.diagnostic, `${type}: invalid conversion`)
      assert.equal(error.source.classname, 'tests/pr11-rate.test.ts')
      return true
    })
  }
  const rows = await reportRows(report('AssertionError', 'expected 1 to equal 2'))
  assert.equal(rows[0].state, 'failed')
  assert.equal(rows[0].name, 'rates > converts currency')
})
