import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

test('pr7 待确认摘要展示交付范围而不展开环境变量和内联脚本', async t => {
  const { localConfig, projectInfo } = await import('../../mac/executor/local-projects.mjs')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr7-summary-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = JSON.stringify({ description: 'demo', integration: 'full', lanes: { critical: ['src/core/**', 'db/**'] }, ci: {
    env: { SAMPLE: 'private-environment-value' },
    stages: { test: ['npm test', 'node -e "console.log(123456789)"'], eval: ['npm run evaluate'] },
    check: ['test'], evaluate: { stage: 'eval', dir: 'tests', junit: 'eval.xml' }
  }, cd: { merge: 'squash', publish: './publish.sh' } })
  const state = { file: '.bruma/project.yml', config: localConfig(source), revision: createHash('sha256').update(source).digest('hex') }
  const project = projectInfo({ path: root, name: 'demo', repo: 'example/demo', deliveryEligible: true }, state, join(root, 'settings.json'))
  assert.equal(project.configState, 'pending-confirm')
  assert.equal(project.runnable, false)
  assert.equal(project.cdRunnable, false)
  const summary = project.pendingSummary
  assert.ok(summary, '待确认项目应提供可供人工核对的摘要')
  assert.equal(summary.integration, 'full')
  assert.deepEqual(summary.checkStages, ['test'])
  assert.ok(Array.isArray(summary.checkCommands), '摘要应包含检查命令列表')
  assert.match(summary.checkCommands[0], /npm test/)
  assert.equal(summary.evaluateStage, 'eval')
  assert.equal(summary.evaluateCommand, 'npm run evaluate')
  assert.equal(summary.evaluateDir, 'tests')
  assert.equal(summary.evaluateJunit, '$OUT/eval.xml')
  assert.deepEqual(summary.criticalPaths, ['src/core/**', 'db/**'])
  assert.equal(summary.merge, 'squash')
  assert.equal(summary.publish, './publish.sh')
  assert.doesNotMatch(JSON.stringify(summary), /private-environment-value|123456789/)
})
