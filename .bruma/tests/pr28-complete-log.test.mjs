import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('pr28 preserves complete failed check bytes after the run directory is removed', async t => {
  const mod = await import('../../mac/executor/check-log.mjs').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return {}
  })
  assert.equal(typeof mod.checkReport, 'function', 'Worker must support persistent failed check reports')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr28-data-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run = join(root, 'temporary-run')
  mkdirSync(run)
  const file = join(run, 'run.log')
  const bytes = Buffer.concat([
    Buffer.from('not ok 1 - 保存完整输出\n  token=local-only-value\n'),
    Buffer.from('ordinary diagnostic output\n'.repeat(30000)),
    Buffer.from([0x00, 0xff, 0xfe, 0x0d, 0x0a]),
    Buffer.from('final diagnostic without newline')
  ])
  writeFileSync(file, bytes)
  const report = mod.checkReport(file, join(root, 'executor.json'), { number: 28, head: 'abcdef01'.repeat(5) }, { stage: 'test', index: 2, code: 7 })
  rmSync(run, { recursive: true })
  const folder = join(root, 'check-logs')
  const names = readdirSync(folder)
  assert.equal(names.length, 1, 'one failed run must produce one persistent log')
  const saved = join(folder, names[0])
  assert.deepEqual(readFileSync(saved), bytes, 'the saved file must not be truncated, decoded, or sanitized')
  assert.equal(statSync(saved).mode & 0o777, 0o600, 'private raw output must be owner-only')
  assert.ok(report.log.includes(`check-logs/${names[0]}`), 'the report must identify the saved file')
  assert.ok(!report.log.includes(root), 'the custom data directory must stay private')
  assert.match(report.summary.join('\n'), /退出码 7/)
  assert.doesNotMatch(report.summary.join('\n'), /local-only-value|ordinary diagnostic|final diagnostic/)
})
