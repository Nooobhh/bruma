import test from 'node:test'
import assert from 'node:assert/strict'
import { EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'

test('pr11 pytest traceback source cannot turn a KeyError into an assertion', async () => {
  const { reportRows } = await import('../../mac/executor/ci-snapshot.mjs')
  assert.equal(typeof reportRows, 'function', 'JUnit validation must be available')
  const report = (message, detail) => `<testsuites name="pytest tests"><testsuite name="pytest" tests="1" failures="1" errors="0"><testcase classname="tests.test_pr11_config" name="test_config"><failure message="${message}">${detail}</failure></testcase></testsuite></testsuites>`
  const runtime = report(`KeyError: 'port'`, `def test_config():\n&gt;    assert config['port'] == 443\nE    KeyError: 'port'`)
  await assert.rejects(reportRows(runtime), error => {
    assert.ok(error instanceof EvalTestRunError)
    assert.match(error.diagnostic, /^KeyError:/)
    assert.equal(error.source.name, 'test_config')
    return true
  })
  const assertion = await reportRows(report('assert 80 == 443', `&gt; assert config['port'] == 443\nE assert 80 == 443`))
  assert.equal(assertion[0].state, 'failed')
  const missingRaise = await reportRows(report(`Failed: DID NOT RAISE &lt;class 'ValueError'&gt;`, 'E Failed: DID NOT RAISE'))
  assert.equal(missingRaise[0].state, 'failed')
})
