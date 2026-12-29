import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { confirmProject } from '../../mac/cli/worker.mjs'
import { readApprovedConfig } from '../../mac/executor/config-approval.mjs'
import { admission } from '../../mac/executor/local-projects.mjs'

test('pr16: changing an external project configuration requires fresh confirmation and leaves the old approval untouched on refusal', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-binding-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'projects'), dir = join(root, 'demo'), settingsPath = join(home, 'settings.json')
  const settings = { projectsRoot: root, owners: ['team'], exclude: [] }
  mkdirSync(join(dir, '.bruma'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/team/demo.git')
  writeFileSync(join(dir, '.gitignore'), '.bruma/\n')
  const file = join(dir, '.bruma/project.yml')
  writeFileSync(file, 'description: demo\ncd:\n  merge: merge\n')
  const gh = async route => route === 'user' ? 'alice' : JSON.stringify({ owner: 'team', push: true })
  await assert.doesNotReject(() => confirmProject(settings, dir, { settingsPath, gh, confirmExternalOwner: true }), 'Initial external confirmation must succeed with verified write access')
  const original = readApprovedConfig(settingsPath, dir)
  assert.ok(original, 'Initial external approval must be persisted')
  assert.equal(original.externalOwner, true)
  appendFileSync(file, '\n# reviewed configuration changed\n')
  await assert.rejects(confirmProject(settings, dir, { settingsPath, gh }), /--confirm-external-owner/)
  assert.deepEqual(readApprovedConfig(settingsPath, dir), original)
  let updated
  await assert.doesNotReject(async () => {
    updated = await confirmProject(settings, dir, { settingsPath, gh, confirmExternalOwner: true })
  }, 'Explicit confirmation must approve the updated configuration')
  const current = readApprovedConfig(settingsPath, dir)
  assert.ok(current, 'Updated approval must be persisted')
  assert.notEqual(current.revision, original.revision)
  assert.equal(current.revision, updated.revision)
  assert.equal(current.externalOwner, true)
  let admitted
  await assert.doesNotReject(async () => {
    admitted = await admission(settings, dir, settingsPath)
  }, 'The updated approval must permit local admission')
  assert.equal(admitted.repo, 'team/demo')
})
