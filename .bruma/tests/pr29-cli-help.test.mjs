import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('PR29 CLI advertises explicit retry with a PR target and optional wait', t => {
  const home = mkdtempSync(join(tmpdir(), 'bruma-pr29-help-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const entry = fileURLToPath(new URL('../../bin/bruma.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [entry, '--help'], { encoding: 'utf8', cwd: home, env: { ...process.env, HOME: home, NODE_TEST_CONTEXT: undefined }, timeout: 10000 })
  assert.equal(result.status, 0, `help should work without an installed Worker: ${result.stderr}`)
  const output = result.stdout + result.stderr
  assert.match(output, /bruma\s+retry\s+<owner\/repo#PR>\s+\[--wait\]/, 'retry usage must document its target and optional wait mode')
  assert.match(output, /bruma\s+ship\s+<owner\/repo#PR>\s+\[--wait\]/, 'ship must remain separately available')
})
