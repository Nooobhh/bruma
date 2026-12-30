import assert from 'node:assert/strict'
import test from 'node:test'

test('pr28 does not publish private assertion operands from pytest failure summaries', async () => {
  const mod = await import('../../mac/executor/check-log.mjs').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return {}
  })
  assert.equal(typeof mod.publicSummary, 'function', 'pytest failures need a sanitized public summary')
  const output = [
    'FAILED tests/test_profile.py::test_display_name - AssertionError: assert \'private-customer@example.invalid\' == \'anonymous\'',
    '  Full comparison follows',
    '  private-customer@example.invalid'
  ].join('\n')
  const summary = mod.publicSummary(output).join('\n')
  assert.doesNotMatch(summary, /private-customer@example\.invalid/, 'assertion operands can contain private application data and belong only in the local log')
  assert.match(summary, /tests\/test_profile\.py::test_display_name|AssertionError/, 'retain a useful test identifier or error type')
})
