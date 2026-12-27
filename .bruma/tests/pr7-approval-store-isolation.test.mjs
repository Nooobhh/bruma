import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('pr7 更新和撤销单个项目批准不会影响其他项目', async t => {
  const approvalModule = new URL('../../mac/executor/config-approval.mjs', import.meta.url)
  assert.ok(existsSync(approvalModule), '应提供本机项目配置批准存储')
  const { approveProjectConfig, clearApprovedConfig, readApprovedConfig } = await import(approvalModule.href)
  assert.equal(typeof readApprovedConfig, 'function', '应提供批准记录读取操作')
  assert.equal(typeof approveProjectConfig, 'function', '应提供项目配置批准操作')
  assert.equal(typeof clearApprovedConfig, 'function', '应提供批准记录撤销操作')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr7-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settings = join(root, 'settings.json')
  const first = join(root, 'first'), second = join(root, 'second')
  const entry = { repo: 'example/first', revision: '1'.repeat(64), integration: 'ci' }
  approveProjectConfig(settings, first, entry)
  approveProjectConfig(settings, second, { repo: 'example/second', revision: '2'.repeat(64), integration: 'full' })
  const preserved = readApprovedConfig(settings, second)
  assert.ok(preserved, '第二个项目的批准记录应存在')
  approveProjectConfig(settings, first, { ...entry, revision: '3'.repeat(64) })
  const updated = readApprovedConfig(settings, first)
  assert.ok(updated, '第一个项目的批准记录应存在')
  assert.equal(updated.revision, '3'.repeat(64))
  clearApprovedConfig(settings, first)
  assert.equal(readApprovedConfig(settings, first), undefined)
  assert.deepEqual(readApprovedConfig(settings, second), preserved)
  const file = join(root, 'approved-configs.json')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(stored.approved), [second])
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(root).filter(name => name.endsWith('.tmp') || name.endsWith('.lock')), [])
})
