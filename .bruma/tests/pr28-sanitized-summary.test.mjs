import assert from 'node:assert/strict'
import test from 'node:test'
import { hostname } from 'node:os'

test('pr28 keeps local paths credentials and unrecognized log context out of public summaries', async () => {
  const mod = await import('../../mac/executor/check-log.mjs').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return {}
  })
  assert.equal(typeof mod.publicSummary, 'function', 'the Worker must sanitize public failure output')
  const output = [
    'not ok 1 - /Users/buildperson/work/checkout.spec.ts',
    'not ok 2 - /home/buildperson/cache/test.js',
    'not ok 3 - /private/var/folders/buildperson/log',
    'not ok 4 - C:\\Users\\buildperson\\checkout.test.ts',
    'not ok 5 - api_key=example-private-value',
    'not ok 6 - Authorization: Bearer example-private-value',
    'not ok 7 - https://buildperson:example-private-value@example.invalid/path',
    `not ok 8 - ${hostname()} local connection`,
    'not ok 9 - 购物车 > 拒绝无效数量',
    '  password=example-private-value',
    '  internal trace from buildperson',
    'unrecognized diagnostic tail'
  ].join('\n')
  const summary = mod.publicSummary(output)
  assert.deepEqual(summary, ['not ok 9 - 购物车 > 拒绝无效数量'])
  assert.deepEqual(mod.publicSummary('ordinary setup output\nprivate fallback text\n'), [], 'unrecognized tail lines must never become a public summary')
})
