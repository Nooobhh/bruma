import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { confirmProject } from '../../mac/cli/worker.mjs'
import { readApprovedConfig } from '../../mac/executor/config-approval.mjs'

test('pr16: explicit external confirmation cannot substitute for GitHub write access', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-denied-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'projects'), dir = join(root, 'demo'), settingsPath = join(home, 'settings.json')
  const settings = { projectsRoot: root, owners: ['team'], exclude: [] }
  mkdirSync(join(dir, '.bruma'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/team/demo.git')
  writeFileSync(join(dir, '.gitignore'), '.bruma/\n')
  const file = join(dir, '.bruma/project.yml')
  const source = 'description: demo\ncd:\n  merge: merge\n'
  writeFileSync(file, source)
  const calls = []
  const gh = async route => {
    calls.push(route)
    if (route === 'user') return 'collaborator'
    if (route === 'repos/team/demo') return JSON.stringify({ owner: 'team', push: false, admin: false })
    throw new Error('Unexpected GitHub request')
  }
  await assert.rejects(confirmProject(settings, dir, { settingsPath, gh, confirmExternalOwner: true }), /没有写权限/)
  assert.deepEqual(calls, ['user', 'repos/team/demo'])
  assert.equal(readApprovedConfig(settingsPath, dir), undefined)
  assert.equal(readFileSync(file, 'utf8'), source)
})
