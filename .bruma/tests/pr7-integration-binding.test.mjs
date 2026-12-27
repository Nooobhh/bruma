import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

test('pr7 同一摘要和仓库不能复用其他接入方式的批准', async t => {
  const { localConfig, projectInfo } = await import('../../mac/executor/local-projects.mjs')
  const approvalModule = new URL('../../mac/executor/config-approval.mjs', import.meta.url)
  assert.ok(existsSync(approvalModule), '应提供绑定接入方式的配置批准存储')
  const { approveProjectConfig } = await import(approvalModule.href)
  assert.equal(typeof approveProjectConfig, 'function', '应提供项目配置批准操作')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr7-mode-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settings = join(root, 'settings.json')
  const source = 'description: demo\nintegration: cd\ncd:\n  merge: merge\n'
  const revision = createHash('sha256').update(source).digest('hex')
  const item = { path: root, name: 'demo', repo: 'example/demo', deliveryEligible: true }
  const state = { file: '.bruma/project.yml', config: localConfig(source), revision }
  approveProjectConfig(settings, root, { revision, repo: item.repo, integration: 'ci' })
  const mismatched = projectInfo(item, state, settings)
  assert.equal(mismatched.configState, 'pending-confirm')
  assert.equal(mismatched.cdRunnable, false)
  assert.ok(mismatched.pendingSummary, '接入方式不匹配时应提供待确认摘要')
  assert.equal(mismatched.pendingSummary.integration, 'cd')
  approveProjectConfig(settings, root, { revision, repo: item.repo, integration: 'cd' })
  assert.equal(projectInfo(item, state, settings).cdRunnable, true)
})
