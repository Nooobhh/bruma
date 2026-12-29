import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configFile, loadConfig } from '../../mac/cli/boxci.mjs'

test('pr12: 新旧 project.yml 结构对相同阶段产生相同执行配置', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr12-schema-compat-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.bruma'))
  const active = join(root, '.bruma/project.yml')
  writeFileSync(join(root, '.boxci.yml'), 'stages: [broken\n')
  const variants = [
    'description: 示例\nname: demo\nci:\n  env:\n    COUNT: 3\n  local: [test]\n  stages:\n    test: npm test\n    build: [npm run build]\n  check: [test]\ncd:\n  publish: ./deploy.sh\n',
    'description: 示例\nname: demo\nenv:\n  COUNT: 3\nlocal: [test]\nstages:\n  test: npm test\n  build: [npm run build]\ndelivery:\n  publish: ./deploy.sh\n'
  ]
  for (const source of variants) {
    writeFileSync(active, source)
    assert.deepEqual(loadConfig(configFile(root)), {
      name: 'demo', env: { COUNT: '3' }, local: ['test'],
      stages: { test: ['npm test'], build: ['npm run build'] }
    })
  }
})
