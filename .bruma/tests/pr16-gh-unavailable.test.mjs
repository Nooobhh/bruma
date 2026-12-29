import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { confirmProject } from '../../mac/cli/worker.mjs'
import { readApprovedConfig } from '../../mac/executor/config-approval.mjs'

test('pr16: missing GitHub identity or incomplete permission response fails closed without approval', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-gh-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'projects'), dir = join(root, 'demo'), settingsPath = join(home, 'settings.json')
  const settings = { projectsRoot: root, owners: ['alice'], exclude: [] }
  mkdirSync(join(dir, '.bruma'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/alice/demo.git')
  writeFileSync(join(dir, '.gitignore'), '.bruma/\n')
  writeFileSync(join(dir, '.bruma/project.yml'), 'description: demo\ncd:\n  merge: merge\n')
  const responses = [
    { login: 'null', repo: '{}', expected: /gh auth login/ },
    { login: 'alice', repo: 'not JSON', expected: /无法通过 gh 查询/ },
    { login: 'alice', repo: JSON.stringify({ push: true }), expected: /无法通过 gh 查询/ },
    { login: 'alice', repo: JSON.stringify({ owner: 'alice' }), expected: /没有写权限/ }
  ]
  for (const response of responses) {
    const calls = []
    const gh = async route => { calls.push(route); return route === 'user' ? response.login : response.repo }
    await assert.rejects(confirmProject(settings, dir, { settingsPath, gh }), response.expected)
    assert.deepEqual(calls, response.login === 'null' ? ['user'] : ['user', 'repos/alice/demo'])
    assert.equal(readApprovedConfig(settingsPath, dir), undefined)
  }
})
