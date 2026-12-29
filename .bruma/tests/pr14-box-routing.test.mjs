import test from 'node:test'
import assert from 'node:assert/strict'
import { runsLocally, validateConfig } from '../../mac/cli/boxci.mjs'

test('pr14 本机别名和远端机器对混合阶段采用整轮一致的执行位置', () => {
  const stages = { lint: ['echo lint'], test: ['echo test'], build: ['echo build'] }
  for (const box of [undefined, 'worker', 'local']) {
    const config = validateConfig({ box, stages, local: ['lint'] })
    assert.equal(runsLocally(config, ['build']), true, String(box))
    assert.equal(runsLocally(config, ['lint', 'test', 'build']), true, String(box))
  }
  const remote = validateConfig({ box: 'ci-machine', stages, local: ['lint', 'test'] })
  assert.equal(runsLocally(remote, ['lint', 'test']), true)
  assert.equal(runsLocally(remote, ['build', 'lint']), false)
  assert.equal(runsLocally(remote, ['lint', 'build']), false)
  assert.equal(runsLocally(remote, ['build']), false)
  assert.equal(runsLocally(remote, []), false)
})
