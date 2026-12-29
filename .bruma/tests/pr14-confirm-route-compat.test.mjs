import test from 'node:test'
import assert from 'node:assert/strict'
import { parseLanes } from '../../mac/executor/lanes.ts'
import { deliveryLane } from '../../mac/executor/ci-evidence.mjs'

test('pr14 项目与调用方确认规则重叠时只报告实际命中的唯一模式', () => {
  let rules
  assert.doesNotThrow(() => {
    rules = parseLanes({ confirm: ['schema/**', 'schema/**', 'billing/**'] })
  }, '项目路径规则必须接受包含重复模式的 lanes.confirm')
  const changes = [{ path: 'schema/plan.md', added: 1, deleted: 0 }, { path: 'schema/table.sql', added: 1, deleted: 0 }]
  const extra = ['schema/**', 'plan.md', 'plan.md', 'unused/**']
  const before = JSON.stringify({ rules, extra })
  const route = deliveryLane(rules, changes, extra)
  assert.equal(route.lane, 'full')
  assert.deepEqual(route.risk, ['schema/**', 'plan.md'])
  assert.equal(JSON.stringify({ rules, extra }), before, '分流不应修改项目或调用方配置')
  assert.deepEqual(deliveryLane(rules, changes).risk, ['schema/**'])
})
