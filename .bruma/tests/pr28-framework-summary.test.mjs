import assert from 'node:assert/strict'
import test from 'node:test'

test('pr28 publishes recognizable and deduplicated failure titles across common test frameworks', async () => {
  const mod = await import('../../mac/executor/check-log.mjs').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return {}
  })
  assert.equal(typeof mod.publicSummary, 'function', 'failed check output needs a public summary')
  const examples = [
    ['Node TAP', 'not ok 3 - 订单 > 拒绝重复提交', 'not ok 3 - 订单 > 拒绝重复提交'],
    ['Vitest', 'FAIL test/cart.spec.ts > checkout > rejects duplicate', 'FAIL test/cart.spec.ts > checkout > rejects duplicate'],
    ['pytest', 'FAILED tests/test_cart.py::test_duplicate - assert 2 == 1', 'FAILED tests/test_cart.py::test_duplicate'],
    ['Go', '--- FAIL: TestCheckout/duplicate (0.02s)', '--- FAIL: TestCheckout/duplicate'],
    ['Rust', 'test checkout::reject_duplicate ... FAILED', 'test checkout::reject_duplicate ... FAILED']
  ]
  for (const [framework, title, expected] of examples) {
    const output = [title, '  diagnostic detail not intended for publication', title, '  diagnostic detail not intended for publication'].join('\n')
    const summary = mod.publicSummary(output)
    assert.equal(summary.filter(line => line.includes(expected)).length, 1, `${framework}: expected one recognizable title, got ${JSON.stringify(summary)}`)
    assert.ok(!summary.join('\n').includes('diagnostic detail'), `${framework}: private context must not be published`)
  }
})
