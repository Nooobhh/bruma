import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from 'yaml'
import { composeProjectFile } from '../../mac/executor/project.ts'

test('pr12: 初始化和迁移配置构造器不再导入旧 boxci 内容且保留交付配置', () => {
  const input = {
    description: '已有项目',
    boxci: '# 旧阶段\nenv:\n  OLD: legacy\nlocal: [test]\nstages:\n  test: npm test\n',
    delivery: '# 保留交付说明\npublish: ./deploy.sh\n'
  }
  for (const local of [false, true]) {
    const text = composeProjectFile(input, local)
    assert.deepEqual(parse(text), {
      description: '已有项目',
      [local ? 'cd' : 'delivery']: { publish: './deploy.sh' }
    })
    assert.match(text, /保留交付说明/)
    assert.doesNotMatch(text, /旧阶段|npm test|legacy/)
  }
})
