import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lookAt, verdict } from '../../mac/hooks/guard.mjs'

test('pr12: Hook 在仓库子目录执行时也忽略旧阶段和本机豁免', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr12-hook-legacy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'])
  const inner = join(root, 'frontend')
  mkdirSync(inner)
  writeFileSync(join(root, '.boxci.yml'), 'local: [test]\nstages:\n  test: npm test\n  build: npm run build\n')
  const checkIgnored = () => {
    const project = lookAt(inner)
    assert.equal(project.stages, null)
    assert.deepEqual(project.local, [])
    assert.equal(verdict('npm run build', inner, lookAt), null)
    const message = verdict('go test ./...', inner, lookAt)
    assert.match(message, /\.bruma\/project\.yml/)
    assert.doesNotMatch(message, /\.boxci\.yml/)
  }
  checkIgnored()
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma/project.yml'), 'description: 仅登记\nintegration: none\n')
  checkIgnored()
})
