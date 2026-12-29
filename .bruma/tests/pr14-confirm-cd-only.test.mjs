import test from 'node:test'
import assert from 'node:assert/strict'
import { delivery } from '../../test/mac/cd-fixture.mjs'

test('pr14 仅接入 CD 的项目也必须在合并确认路径前取得人工批准', async t => {
  let f
  assert.doesNotThrow(() => {
    f = delivery(t, { ci: false, cd: { merge: 'merge' }, lanes: { confirm: ['value.mjs'] } })
  }, '仅接入 CD 的项目必须接受 lanes.confirm 配置')
  const pending = await f.run()
  assert.equal(pending.state, 'manual', JSON.stringify(pending))
  assert.equal(f.state.merges, 0)
  const approved = await f.decide(pending)
  assert.equal(approved.state, 'success', JSON.stringify(approved))
  assert.equal(f.state.merges, 1)
})
