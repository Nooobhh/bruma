import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('pr7 损坏的批准记录拒绝读取和修改且保留原始文件', async t => {
  const approvalModule = new URL('../../mac/executor/config-approval.mjs', import.meta.url)
  assert.ok(existsSync(approvalModule), '应提供本机项目配置批准存储')
  const { readApprovedConfig, approveProjectConfig, clearApprovedConfig } = await import(approvalModule.href)
  assert.equal(typeof readApprovedConfig, 'function', '应提供批准记录读取操作')
  assert.equal(typeof approveProjectConfig, 'function', '应提供项目配置批准操作')
  assert.equal(typeof clearApprovedConfig, 'function', '应提供批准记录撤销操作')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr7-corrupt-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settings = join(root, 'settings.json')
  const file = join(root, 'approved-configs.json')
  const project = join(root, 'demo')
  const entry = { revision: 'a'.repeat(64), repo: 'example/demo', integration: 'cd', approvedAt: '2025-01-01T00:00:00.000Z' }
  const invalid = [
    '{"version":1,"approved":',
    JSON.stringify({ version: 2, approved: { [project]: entry } }),
    JSON.stringify({ version: 1, approved: { [project]: { ...entry, approvedAt: 'not-a-date' } } }),
    JSON.stringify({ version: 1, approved: { [project]: entry, [join(root, 'other')]: { ...entry, revision: 'truncated' } } }),
    JSON.stringify({ version: 1, approved: { [project]: { ...entry, integration: 'none' } } })
  ]
  for (const raw of invalid) {
    writeFileSync(file, raw)
    for (const operation of [readApprovedConfig, approveProjectConfig, clearApprovedConfig]) {
      assert.throws(() => operation(settings, project, entry), /确认记录/)
      assert.equal(readFileSync(file, 'utf8'), raw)
    }
  }
})
