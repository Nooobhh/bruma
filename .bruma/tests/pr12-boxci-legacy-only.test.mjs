import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configFile, loadConfig, UsageError } from '../../mac/cli/boxci.mjs'

test('pr12: 仅有旧配置时 boxci 报缺少 project.yml 而不读取旧阶段', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr12-legacy-only-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, '.boxci.yml'), 'local: [test]\nstages:\n  test: npm test\n')
  assert.throws(() => loadConfig(configFile(root)), error => {
    assert.ok(error instanceof UsageError)
    assert.match(error.message, /找不到配置文件/)
    assert.ok(error.message.includes(join(root, '.bruma/project.yml')))
    assert.doesNotMatch(error.message, /\.boxci\.yml/)
    return true
  })
})
