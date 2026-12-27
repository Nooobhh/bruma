import test from 'node:test'
import assert from 'node:assert/strict'
import { junitCases } from '../../mac/executor/junit.ts'
import { matchCases } from '../../mac/executor/ci-snapshot.mjs'

test('pr11 pytest distinguishes assertion failures from skipped and setup errors', () => {
  const xml = `<testsuites name="pytest tests"><testsuite name="pytest" tests="4" failures="1" skipped="1" errors="1"><testcase classname="tests.test_pr11_orders" name="test_ok"/><testcase classname="tests.test_pr11_orders" name="test_total"><failure message="assert 10 == 12">E   assert 10 == 12</failure></testcase><testcase classname="tests.test_pr11_orders" name="test_optional"><skipped type="pytest.skip" message="optional backend unavailable">backend missing</skipped></testcase><testcase classname="tests.test_pr11_orders" name="test_setup"><error message="failed on setup with RuntimeError: no database">fixture setup failed</error></testcase></testsuite></testsuites>`
  const rows = junitCases(xml)
  assert.deepEqual(rows.map(row => row.state), ['passed', 'failed', 'invalid', 'invalid'])
  assert.equal(rows[1].message, 'assert 10 == 12')
  assert.equal(rows[2].type, 'pytest.skip')
  assert.equal(rows[2].message, 'optional backend unavailable')
  assert.match(rows[3].message, /failed on setup/)
  assert.match(rows[3].detail, /fixture setup failed/)
  for (const row of rows.slice(2)) {
    assert.throws(() => matchCases([{ file: 'tests/test_pr11_orders.py', name: row.name }], [row]), /未运行/)
  }
})
