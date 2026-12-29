import test from 'node:test'
import assert from 'node:assert/strict'
import { delivery } from '../../test/mac/cd-fixture.mjs'

test('pr14 旧 executor 确认路径不再覆盖独立项目的确认范围', async t => {
  let f
  assert.doesNotThrow(() => {
    f = delivery(t, { ci: true, confirmPaths: ['value.mjs'], lanes: { confirm: ['database/**'], small: { files: 3, lines: 30 } } })
  }, '项目确认规则与旧 executor 字段必须能够同时存在')
  const result = await f.run()
  assert.equal(result.state, 'success', JSON.stringify(result))
  assert.equal(f.state.models, 0, '未命中项目确认路径的小改动不应强制评估')
  assert.equal(f.state.merges, 1, '旧全局字段不应产生额外的人工确认门禁')
})
