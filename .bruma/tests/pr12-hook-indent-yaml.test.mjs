import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../../mac/cli/boxci.mjs'
import { lookAt } from '../../mac/hooks/guard.mjs'

test('pr12: 四空格缩进的合法 ci 配置不会被 Hook 误判为未接入', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr12-hook-indent-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'])
  mkdirSync(join(root, '.bruma'))
  const file = join(root, '.bruma/project.yml')
  writeFileSync(file, 'description: 示例\nintegration: none\nci:\n    local: [test]\n    stages:\n        test: npm test\n        build: npm run build\n')
  const config = loadConfig(file)
  assert.deepEqual(config.local, ['test'])
  assert.deepEqual(Object.keys(config.stages), ['test', 'build'])
  const project = lookAt(root)
  assert.deepEqual(project.stages, Object.keys(config.stages))
  assert.deepEqual(project.local, config.local)
})
