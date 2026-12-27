import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

test('pr7 骨架独立于旧 BoxCI 配置并保留目标接入方式', async t => {
  const { composeDraftProjectFile } = await import('../../mac/executor/project.ts')
  const { inspect, projectInfo, configHint } = await import('../../mac/executor/local-projects.mjs')
  assert.equal(typeof composeDraftProjectFile, 'function', '应提供项目骨架生成能力')
  assert.equal(typeof configHint, 'function', '应提供项目配置补全提示')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr7-draft-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', root])
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.gitignore'), '.bruma/\n')
  writeFileSync(join(root, '.boxci.yml'), 'stages: [invalid yaml')
  const file = join(root, '.bruma/project.yml')
  const text = composeDraftProjectFile({ description: '独立交付示例', integration: 'full' })
  writeFileSync(file, text)
  const state = await inspect(root)
  const project = projectInfo({ path: root, name: 'demo', repo: 'example/demo', deliveryEligible: true }, state, join(root, 'settings.json'))
  assert.equal(project.registered, true)
  assert.equal(project.configState, 'draft')
  assert.equal(project.intendedIntegration, 'full')
  assert.equal(project.ci, false)
  assert.equal(project.cd, false)
  assert.equal(project.runnable, false)
  assert.equal(project.cdRunnable, false)
  assert.match(text, /status:\s*draft/)
  for (const field of ['critical', 'test', 'eval', 'evaluate', 'cd']) assert.match(text, new RegExp('\\b' + field + ':'))
  assert.match(configHint(project), /补全/)
  assert.match(configHint(project), /JUnit/)
  assert.equal(readFileSync(join(root, '.boxci.yml'), 'utf8'), 'stages: [invalid yaml')
})
