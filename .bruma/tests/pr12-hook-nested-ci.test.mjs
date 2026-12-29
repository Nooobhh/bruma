import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lookAt, verdict } from '../../mac/hooks/guard.mjs'

test('pr12: Hook 只使用 ci 下的阶段和 local，不沿用旧文件的本机豁免', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr12-hook-nested-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'])
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.boxci.yml'), 'local: [test]\nstages:\n  test: npm test\n  obsolete: npm run obsolete\n')
  writeFileSync(join(root, '.bruma/project.yml'), 'description: 示例项目\nintegration: none\nci: # 独立检查\n  local: [lint]\n  stages:\n    test: npm test\n    lint: npm run lint\ncd:\n  publish: ./deploy.sh\n')
  const project = lookAt(root)
  assert.deepEqual(project.stages, ['test', 'lint'])
  assert.deepEqual(project.local, ['lint'])
  const message = verdict('npm test', root, lookAt)
  assert.match(message, /boxci run/)
  assert.doesNotMatch(message, /obsolete/)
})
