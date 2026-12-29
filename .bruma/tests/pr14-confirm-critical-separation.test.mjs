import test from 'node:test'
import assert from 'node:assert/strict'
import { delivery } from '../../test/mac/cd-fixture.mjs'

test('pr14 仅命中核心路径时完整评估但不新增人工确认门禁', async t => {
  let f
  assert.doesNotThrow(() => {
    f = delivery(t, { ci: true, lanes: { critical: ['value.mjs'], confirm: ['database/**'] } })
  }, '项目必须支持分别配置 critical 和 confirm')
  const result = await f.run()
  assert.equal(result.state, 'success', JSON.stringify(result))
  assert.equal(f.state.models, 1)
  assert.equal(f.state.merges, 1)
})
