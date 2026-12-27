import test from 'node:test'
import assert from 'node:assert/strict'
import { junitCases } from '../../mac/executor/junit.ts'
import { matchCases } from '../../mac/executor/ci-snapshot.mjs'

test('pr11 pytest same method name in different modules cannot borrow another result', () => {
  const selected = { file: 'tests/payments/test_pr11_status.py', name: 'test_status' }
  const report = (module, failure = '') => `<testsuites name="pytest tests"><testsuite name="pytest"><testcase classname="${module}.TestStatus" name="test_status">${failure}</testcase></testsuite></testsuites>`
  const unrelated = junitCases(report('tests.accounts.test_pr11_status'))
  assert.throws(() => matchCases([selected], unrelated))
  const correct = junitCases(report('tests.payments.test_pr11_status', '<failure message="assert 500 == 200">E assert 500 == 200</failure>'))
  let result
  assert.doesNotThrow(() => { result = matchCases([selected], correct) }, 'The payment module must resolve its own test method')
  assert.equal(result[0].state, 'failed')
  const duplicate = [...correct, { ...correct[0], state: 'passed', detail: '' }]
  assert.throws(() => matchCases([selected], duplicate), undefined, 'Ambiguous results must not be selected by name alone')
})
