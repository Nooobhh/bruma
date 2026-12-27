import test from 'node:test'
import assert from 'node:assert/strict'
import { EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'

test('pr11 pytest collection errors preserve the originating module and import diagnostic', async () => {
  const { reportRows } = await import('../../mac/executor/ci-snapshot.mjs')
  assert.equal(typeof reportRows, 'function', 'JUnit validation must be available')
  const report = (message, detail) => `<testsuites name="pytest tests"><testsuite name="pytest" errors="1" failures="0" tests="1"><testcase classname="" name=".bruma.tests.test_pr11_api"><error message="${message}">${detail}</error></testcase></testsuite></testsuites>`
  const detail = `ImportError while importing test module\n.bruma/tests/test_pr11_api.py:1: in &lt;module&gt;\n    from catalog import lookup\nE   ImportError: cannot import name 'lookup' from 'catalog' (/work/catalog.py)`
  await assert.rejects(reportRows(report('collection failure', detail)), error => {
    assert.ok(error instanceof EvalTestRunError)
    assert.equal(error.collection, true)
    assert.equal(error.source.name, '.bruma.tests.test_pr11_api')
    assert.match(error.diagnostic, /ImportError: cannot import name 'lookup' from 'catalog'/)
    return true
  })
  await assert.rejects(reportRows(report('failed on setup with RuntimeError', 'fixture unavailable')), error => {
    assert.ok(error instanceof EvalTestRunError)
    assert.notEqual(error.collection, true)
    return true
  })
})
