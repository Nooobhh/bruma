import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../../mac/cli/boxci.mjs'
import { lookAt, verdict } from '../../mac/hooks/guard.mjs'

test('pr12: Hook 与 boxci 对行内 YAML 的 ci.stages 和 local 判断一致', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr12-hook-flow-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'])
  mkdirSync(join(root, '.bruma'))
  const file = join(root, '.bruma/project.yml')
  writeFileSync(file, 'description: 示例\nintegration: none\nci: { stages: { test: npm test, build: npm run build }, local: [test] }\n')
  const config = loadConfig(file)
  assert.deepEqual(Object.keys(config.stages), ['test', 'build'])
  const project = lookAt(root)
  assert.deepEqual(project.stages, Object.keys(config.stages))
  assert.deepEqual(project.local, config.local)
  assert.equal(verdict('npm test', root, lookAt), null)
  assert.match(verdict('npm run build', root, lookAt), /boxci run/)
})
