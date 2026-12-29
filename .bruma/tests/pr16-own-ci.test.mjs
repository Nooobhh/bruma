import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { confirmProject } from '../../mac/cli/worker.mjs'
import { readApprovedConfig } from '../../mac/executor/config-approval.mjs'

test('pr16: CI accepts verified push access for the current owner regardless of legacy owners and casing', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-own-ci-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'projects'), dir = join(root, 'widget'), settingsPath = join(home, 'settings.json')
  const settings = { projectsRoot: root, owners: ['previous-account'], exclude: [] }
  mkdirSync(join(dir, '.bruma'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/Alice/Widget.git')
  writeFileSync(join(dir, '.gitignore'), '.bruma/\n')
  writeFileSync(join(dir, '.bruma/project.yml'), `description: widget
integration: ci
ci:
  local: [test, eval]
  stages:
    test: [npm test]
    eval: [npm test]
  check: [test]
  evaluate: {stage: eval, dir: .bruma/tests, junit: eval.xml}
`)
  const calls = []
  const gh = async route => {
    calls.push(route)
    if (route === 'user') return 'ALICE'
    if (route === 'repos/alice/widget') return JSON.stringify({ owner: 'Alice', push: true, admin: false })
    throw new Error('Unexpected GitHub request')
  }
  let result
  await assert.doesNotReject(async () => {
    result = await confirmProject(settings, dir, { settingsPath, gh })
  }, 'Verified push access for the current owner must enable CI despite outdated legacy owners')
  assert.equal(result.configState, 'approved')
  assert.deepEqual(calls, ['user', 'repos/alice/widget'])
  const approval = readApprovedConfig(settingsPath, dir)
  assert.ok(approval, 'CI approval must be persisted')
  assert.equal(approval.integration, 'ci')
  assert.equal(approval.repo, 'alice/widget')
  assert.notEqual(approval.externalOwner, true)
})
