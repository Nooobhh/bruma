import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('PR31 dead owner recovery does not erase a replacement owner with the same PID', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pr31-owner-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const module = await import('../../mac/cli/boxci-lock.mjs').catch(error => ({ error }))
  assert.equal(typeof module.acquireLocalLock, 'function', `Local lock acquisition is unavailable: ${module.error ?? ''}`)
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  await once(dead, 'close')
  const file = join(home, 'local.lock')
  writeFileSync(file, JSON.stringify({ pid: dead.pid, token: 'previous-run', source: 'worker', project: 'old', stages: ['test'] }))
  const release = await module.acquireLocalLock({ home, project: 'current', stages: ['test'], source: 'cli', waitMs: 2000, intervalMs: 10 })
  let replacement
  try {
    const current = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(current.pid, process.pid)
    assert.equal(current.project, 'current')
    assert.equal(current.source, 'cli')
    assert.ok(typeof current.token === 'string' && current.token.length > 0 && current.token !== 'previous-run')
    replacement = JSON.stringify({ ...current, token: 'new-owner-same-pid', project: 'replacement', source: 'worker' })
    writeFileSync(file, replacement)
  } finally {
    release()
  }
  assert.equal(readFileSync(file, 'utf8'), replacement, 'Releasing an old ownership token must leave the new holder intact')
})
