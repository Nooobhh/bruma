import test from 'node:test'
import assert from 'node:assert/strict'
import { composeLocalProjectFile } from '../../mac/executor/project.ts'
import { localConfig } from '../../mac/executor/local-projects.mjs'

test('pr12: 登记已有顶层 stages 的项目仍按阶段名选择检查并保留命令', () => {
  const source = composeLocalProjectFile({
    description: '原有项目',
    integration: 'ci',
    project: 'description: 原有项目\nstages:\n  verify: npm run verify\n  build: npm run build\n',
    check: 'verify'
  })
  const config = localConfig(source)
  assert.deepEqual(config.ci.check, ['verify'])
  assert.deepEqual(config.ci.stages, {
    verify: ['npm run verify'], build: ['npm run build']
  })
})
