import test from 'node:test'
import assert from 'node:assert/strict'
import { delivery } from '../../test/mac/cd-fixture.mjs'

test('pr14 项目确认路径使小改动完成完整 CI 后等待人工批准才合并', async t => {
  let f
  assert.doesNotThrow(() => {
    f = delivery(t, { ci: true, lanes: { confirm: ['value.mjs'], small: { files: 3, lines: 30 } } })
  }, 'CI/CD 项目必须接受 lanes.confirm 配置')
  const pending = await f.run()
  assert.equal(pending.state, 'manual', JSON.stringify(pending))
  assert.equal(f.state.models, 1, '确认路径不能按小改动免评估')
  assert.equal(f.state.checks, 3, '普通检查和评估的基线、合并快照均应执行')
  assert.equal(f.state.merges, 0, '人工确认之前不能合并')
  const approved = await f.decide(pending)
  assert.equal(approved.state, 'success', JSON.stringify(approved))
  assert.equal(f.state.merges, 1)
})
