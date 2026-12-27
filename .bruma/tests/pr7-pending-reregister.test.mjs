import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

test('pr7 重复登记未修改配置时不应把待人工确认的变更直接启用', async t => {
  const { changeProject } = await import('../../mac/cli/worker.mjs')
  const { inspect, projectInfo } = await import('../../mac/executor/local-projects.mjs')
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-pr7-reregister-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const projects = join(home, 'projects'), root = join(projects, 'demo')
  mkdirSync(join(root, '.bruma'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/example/demo.git')
  writeFileSync(join(root, '.gitignore'), '.bruma/\n')
  const source = 'description: demo\nintegration: cd\ncd:\n  merge: squash\n'
  const file = join(root, '.bruma/project.yml')
  writeFileSync(file, source)
  const settingsPath = join(home, 'settings.json')
  const settings = { mode: 'standalone', projectsRoot: projects, workRoot: projects, owners: ['example'] }
  writeFileSync(settingsPath, JSON.stringify(settings))
  const item = { path: root, name: 'demo', repo: 'example/demo', deliveryEligible: true }
  const before = projectInfo(item, await inspect(root), settingsPath)
  assert.equal(before.configState, 'pending-confirm')
  const result = await changeProject(settings, 'register', root, { settingsPath })
  assert.equal(readFileSync(file, 'utf8'), source)
  assert.equal(result.configState, 'pending-confirm', '没有明确的确认操作，重复登记不能批准现有配置')
  assert.equal(result.cdRunnable, false)
  assert.equal(existsSync(join(home, 'approved-configs.json')), false)
})
