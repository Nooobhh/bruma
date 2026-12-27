import test from 'node:test'
import assert from 'node:assert/strict'
import { junitCases } from '../../mac/executor/junit.ts'
import { matchCases } from '../../mac/executor/ci-snapshot.mjs'

test('pr11 pytest class methods map to their exact Python module', () => {
  const selected = { file: '.bruma/tests/test_pr11_inventory.py', name: 'test_available[reserved]' }
  const xml = `<testsuites name="pytest tests"><testsuite name="pytest" errors="0" failures="1" skipped="0" tests="1"><testcase classname=".bruma.tests.test_pr11_inventory.TestInventory" name="test_available[reserved]" time="0.001"><failure message="assert 2 == 3">inventory = 2\n&gt; assert inventory == 3\nE   assert 2 == 3</failure></testcase></testsuite></testsuites>`
  const rows = junitCases(xml)
  let result
  assert.doesNotThrow(() => { result = matchCases([selected], rows) }, 'The pytest class method must resolve to its exact Python module')
  assert.equal(result.length, 1)
  assert.equal(result[0].state, 'failed')
  assert.equal(result[0].file, selected.file)
  assert.match(result[0].detail, /assert 2 == 3/)
  for (const file of ['tests/test_pr11_inventory.py', '.bruma/tests/test_pr11_inventory_extra.py', 'other/.bruma/tests/test_pr11_inventory.py']) {
    assert.throws(() => matchCases([{ ...selected, file }], rows), undefined, file)
  }
})
