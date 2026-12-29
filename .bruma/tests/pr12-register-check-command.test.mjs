import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from 'yaml'
import { composeLocalProjectFile } from '../../mac/executor/project.ts'

test('pr12: 没有项目 CI 时登记向导把新输入解释为检查命令而非旧阶段名', () => {
  const source = composeLocalProjectFile({
    description: '新登记项目',
    integration: 'ci',
    project: 'description: 新登记项目\nintegration: none\n',
    boxci: 'stages:\n  obsolete: npm run obsolete\n',
    check: 'npm run verify'
  })
  const config = parse(source)
  assert.deepEqual(config.ci.stages, { test: ['npm run verify'] })
  assert.deepEqual(config.ci.check, ['test'])
  assert.doesNotMatch(source, /obsolete/)
})
