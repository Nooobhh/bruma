import test from 'node:test'
import assert from 'node:assert/strict'

test('pr11 legitimate Python assertion repair is not rejected because identifiers contain is', async () => {
  const { weakenedExpectation } = await import('../../mac/executor/ci-plan.mjs')
  assert.equal(typeof weakenedExpectation, 'function')
  const before = 'def test_status():\n    assert is_valid(response) == True\n'
  const after = 'def test_status():\n    assert is_valid(response) == expected\n'
  assert.equal(weakenedExpectation(before, after), false)
  assert.equal(weakenedExpectation(before, 'def test_status():\n    pass\n'), true)
  assert.equal(weakenedExpectation(before, 'def test_status():\n    assert response == response\n'), true)
})
