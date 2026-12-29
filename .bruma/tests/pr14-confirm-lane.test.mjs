import test from 'node:test'
import assert from 'node:assert/strict'
import { parseLanes, laneOf } from '../../mac/executor/lanes.ts'
import { deliveryLane } from '../../mac/executor/ci-evidence.mjs'

test('pr14 项目确认路径优先于文档免检和小改动直通', () => {
  let rules
  assert.doesNotThrow(() => {
    rules = parseLanes({ confirm: [' migrations/** ', 'release.yml'], docs: ['migrations/**'], small: { files: 3, lines: 30 } })
  }, '项目路径规则必须接受 lanes.confirm')
  const change = path => ({ path, added: 1, deleted: 0 })
  assert.deepEqual(rules.confirm, ['migrations/**', 'release.yml'])
  for (const [path, pattern] of [['migrations/README.md', 'migrations/**'], ['migrations/v2/001.sql', 'migrations/**'], ['release.yml', 'release.yml']]) {
    const changes = [change(path)]
    assert.equal(laneOf(rules, changes).lane, 'full', path)
    const route = deliveryLane(rules, changes)
    assert.equal(route.lane, 'full', path)
    assert.deepEqual(route.risk, [pattern], path)
  }
  const unrelated = deliveryLane(rules, [change('docs/guide.md')])
  assert.equal(unrelated.lane, 'docs')
  assert.deepEqual(unrelated.risk, [])
})
