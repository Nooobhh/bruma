import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

test('pr7 批准只对相同配置内容和仓库身份生效', async t => {
  const { inspect, projectInfo } = await import('../../mac/executor/local-projects.mjs')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr7-identity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', root])
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.gitignore'), '.bruma/\n')
  const settings = join(root, 'settings.json')
  const file = join(root, '.bruma/project.yml')
  const text = 'description: demo\nintegration: cd\ncd:\n  merge: squash\n'
  writeFileSync(file, text)
  const item = { name: 'demo', path: root, repo: 'example/demo', deliveryEligible: true }
  const show = async (repo = item.repo) => projectInfo({ ...item, repo }, await inspect(root), settings)
  const pending = await show()
  assert.equal(pending.configState, 'pending-confirm')
  assert.equal(pending.cdRunnable, false)
  assert.equal(pending.revision, createHash('sha256').update(text).digest('hex'))
  const approvalModule = new URL('../../mac/executor/config-approval.mjs', import.meta.url)
  assert.ok(existsSync(approvalModule), '应提供本机项目配置批准存储')
  const { approveProjectConfig } = await import(approvalModule.href)
  assert.equal(typeof approveProjectConfig, 'function', '应提供项目配置批准操作')
  approveProjectConfig(settings, root, { revision: pending.revision, repo: item.repo, integration: 'cd' })
  const approved = await show()
  assert.equal(approved.configState, 'approved')
  assert.equal(approved.cdRunnable, true)
  const record = JSON.parse(readFileSync(join(root, 'approved-configs.json'), 'utf8')).approved[root]
  assert.equal(record.revision, pending.revision)
  assert.equal(record.repo, item.repo)
  assert.equal(record.integration, 'cd')
  assert.ok(Number.isFinite(Date.parse(record.approvedAt)))
  const moved = await show('example/renamed')
  assert.equal(moved.configState, 'pending-confirm')
  assert.equal(moved.cdRunnable, false)
  writeFileSync(file, text + '# reviewed configuration changed\n')
  const edited = await show()
  assert.notEqual(edited.revision, approved.revision)
  assert.equal(edited.configState, 'pending-confirm')
  assert.equal(edited.cdRunnable, false)
})
