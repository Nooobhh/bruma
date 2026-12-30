import assert from 'node:assert/strict'
import test from 'node:test'
import { verdict } from '../../mac/hooks/guard.mjs'

test('PR30 Agent 不得以不同 CLI 参数顺序确认补发但仍可查询任务', () => {
  const sha = 'a'.repeat(40)
  const commands = [
    `bruma backfill example/demo --commit ${sha} --wait`,
    `bruma --json backfill example/demo --commit=${sha}`,
    `bruma --commit ${sha} --wait backfill example/demo`,
    `bruma --wait --commit=${sha} backfill example/demo --json`,
    `/usr/local/bin/bruma backfill example/demo --commit ${sha}`,
    `node /work/bin/bruma.mjs --commit ${sha} --json backfill example/demo`,
    `env MODE=standalone /usr/local/bin/bruma --wait backfill example/demo --commit=${sha}`
  ]
  for (const command of commands) {
    const result = verdict(command, '/work', () => false)
    assert.equal(typeof result, 'string', `Agent 确认请求必须被拦下：${command}`)
    assert.match(result, /不能代用户确认补发/, command)
  }
  for (const command of ['bruma worker cicd status', 'bruma --json worker cicd status', 'bruma health --json', 'bruma pending']) {
    assert.equal(verdict(command, '/work', () => false), null, `只读查询不应被补发规则误拦：${command}`)
  }
})
