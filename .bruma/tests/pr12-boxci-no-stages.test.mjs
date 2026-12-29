import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configFile, loadConfig, UsageError } from '../../mac/cli/boxci.mjs'

test('pr12: 已登记但未配置阶段的项目不能从旧文件补齐 CI', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr12-no-stages-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma/project.yml'), 'description: 仅登记的项目\nintegration: none\n')
  writeFileSync(join(root, '.boxci.yml'), 'stages:\n  test: npm test\nlocal: [test]\n')
  assert.throws(() => loadConfig(configFile(root)), error => {
    assert.ok(error instanceof UsageError)
    assert.match(error.message, /\.bruma\/project\.yml/)
    assert.match(error.message, /stages/)
    assert.doesNotMatch(error.message, /\.boxci\.yml/)
    return true
  })
})
