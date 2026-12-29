import test from 'node:test'
import assert from 'node:assert/strict'
import { parseLanes } from '../../mac/executor/lanes.ts'

test('pr14 确认路径支持单个模式并拒绝无效项目配置', () => {
  assert.deepEqual(parseLanes(undefined).confirm, [])
  assert.deepEqual(parseLanes({}).confirm, [])
  assert.deepEqual(parseLanes({ confirm: '  secrets/**  ' }).confirm, ['secrets/**'])
  assert.deepEqual(parseLanes({ confirm: [] }).confirm, [])
  for (const confirm of [null, false, 42, '', '  ', ['valid/**', '  '], ['valid/**', 1], { path: 'db/**' }]) {
    assert.throws(() => parseLanes({ confirm }), /lanes\.confirm/, JSON.stringify(confirm))
  }
})
