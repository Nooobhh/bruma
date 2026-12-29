import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { confirmProject } from '../../mac/cli/worker.mjs'
import { readApprovedConfig } from '../../mac/executor/config-approval.mjs'
import { admission } from '../../mac/executor/local-projects.mjs'

test('pr16: external admin requires explicit approval and retains it for offline admission', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-external-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'projects'), dir = join(root, 'demo'), settingsPath = join(home, 'settings.json')
  const settings = { projectsRoot: root, owners: ['unrelated'], exclude: [] }
  mkdirSync(join(dir, '.bruma'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('remote', 'add', 'origin', 'git@github.com:Team/Demo.git')
  writeFileSync(join(dir, '.gitignore'), '.bruma/\n')
  writeFileSync(join(dir, '.bruma/project.yml'), 'description: demo\ncd:\n  merge: merge\n')
  const calls = []
  const gh = async route => {
    calls.push(route)
    if (route === 'user') return 'Alice'
    if (route === 'repos/team/demo') return JSON.stringify({ owner: 'Team', admin: true, push: false })
    throw new Error('Unexpected GitHub request')
  }
  await assert.rejects(confirmProject(settings, dir, { settingsPath, gh }), /team\/demo.*Alice.*--confirm-external-owner/)
  assert.equal(readApprovedConfig(settingsPath, dir), undefined)
  let result
  await assert.doesNotReject(async () => {
    result = await confirmProject(settings, dir, { settingsPath, gh, confirmExternalOwner: true })
  }, 'Explicitly confirmed external administrators must be able to enable CD')
  assert.equal(result.configState, 'approved')
  const approval = readApprovedConfig(settingsPath, dir)
  assert.ok(approval, 'External approval must be persisted')
  assert.equal(approval.externalOwner, true)
  assert.equal(approval.repo, 'team/demo')
  assert.equal(approval.integration, 'cd')
  assert.equal(approval.revision, result.revision)
  let admitted
  await assert.doesNotReject(async () => {
    admitted = await admission(settings, dir, settingsPath)
  }, 'The persisted external approval must permit local admission')
  assert.equal(admitted.repo, 'team/demo')
  assert.deepEqual(calls, ['user', 'repos/team/demo', 'user', 'repos/team/demo'])
})
