import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('PR31 timed-out waiter preserves the live holder and a later waiter can acquire', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pr31-timeout-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const locks = await import('../../mac/cli/boxci-lock.mjs').catch(error => ({ error }))
  assert.equal(typeof locks.acquireLocalLock, 'function', `Local lock acquisition is unavailable: ${locks.error ?? ''}`)
  assert.equal(typeof locks.LocalLockTimeout, 'function')
  const file = join(home, 'local.lock')
  const owner = await locks.acquireLocalLock({ home, source: 'worker', project: 'long-build', stages: ['test'], waitMs: 1000, intervalMs: 10 })
  const original = readFileSync(file, 'utf8')
  const notices = []
  let unexpectedRelease
  try {
    await assert.rejects(async () => {
      unexpectedRelease = await locks.acquireLocalLock({ home, source: 'cli', project: 'waiting-build', stages: ['test'], waitMs: 180, intervalMs: 15, onWait: holder => notices.push(holder) })
    }, error => error instanceof locks.LocalLockTimeout && error.message.includes(String(process.pid)))
    assert.equal(notices.length, 1, 'A waiter must not repeat its notice at every poll')
    assert.equal(notices[0].project, 'long-build')
    assert.equal(notices[0].source, 'worker')
    assert.equal(notices[0].pid, process.pid)
    assert.equal(readFileSync(file, 'utf8'), original, 'Timeout must not modify or release another run’s lock')
  } finally {
    unexpectedRelease?.()
    owner()
  }
  const next = await locks.acquireLocalLock({ home, source: 'cli', project: 'retry-build', stages: ['test'], waitMs: 1000, intervalMs: 10 })
  try {
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).project, 'retry-build')
  } finally {
    next()
  }
  assert.ok(!existsSync(file) || readFileSync(file, 'utf8') === '', 'Released lock must not advertise an active owner')
})
