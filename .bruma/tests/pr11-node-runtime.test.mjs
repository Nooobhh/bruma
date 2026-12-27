import test from 'node:test'
import assert from 'node:assert/strict'
import { boxRun, EvalTestRunError, withSnapshot } from '../../mac/executor/ci-snapshot.mjs'
import { fixture, file } from '../../test/mac/ci-fixture.mjs'

test('pr11 runtime error containing assertion vocabulary is not a failed assertion', async t => {
  const f = fixture(t)
  const broken = { ...file, content: `import test from 'node:test'\ntest('value', () => { throw new TypeError('expect(value).toEqual(2) requires a valid input') })\n` }
  await withSnapshot(f, async tree => {
    await assert.rejects(() => boxRun(f, tree, tree.merged, ['eval'], [broken]), error => {
      assert.ok(error instanceof EvalTestRunError)
      assert.match(error.message, /断言失败/)
      return true
    })
  })
})
