import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, UsageError } from '../../mac/cli/boxci.mjs'

test('pr12: 显式指定旧配置也不能绕过 project.yml 限制', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr12-explicit-legacy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const legacy = join(root, '.boxci.yml')
  writeFileSync(legacy, 'stages:\n  test: npm test\nlocal: [test]\n')
  assert.throws(() => loadConfig(legacy), error => {
    assert.ok(error instanceof UsageError)
    assert.match(error.message, /--config/)
    assert.match(error.message, /\.bruma\/project\.yml/)
    return true
  })
})
