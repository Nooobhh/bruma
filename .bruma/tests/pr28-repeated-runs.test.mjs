import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('pr28 preserves distinct local logs for repeated failures of the same PR head', async t => {
  const mod = await import('../../mac/executor/check-log.mjs').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return {}
  })
  assert.equal(typeof mod.checkReport, 'function', 'failed checks need a persistent report')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr28-retry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const task = { number: 28, head: '0123456789abcdef'.repeat(2) + '01234567' }
  const step = { stage: 'test', index: 1, code: 1 }
  const file = join(root, 'run.log')
  const inputs = ['not ok 1 - first attempt\nfirst trace\n', 'not ok 1 - second attempt\nsecond trace\n']
  const reports = inputs.map(output => {
    writeFileSync(file, output)
    return mod.checkReport(file, join(root, 'executor.json'), task, step)
  })
  const dir = join(root, 'check-logs')
  const files = readdirSync(dir)
  assert.equal(files.length, 2, 'a retry must not overwrite the first failure')
  assert.notEqual(reports[0].log, reports[1].log)
  for (const [i, report] of reports.entries()) {
    const name = files.find(candidate => report.log.endsWith('/' + candidate))
    assert.ok(name, `missing persistent log for attempt ${i + 1}`)
    assert.equal(readFileSync(join(dir, name), 'utf8'), inputs[i])
  }
})
