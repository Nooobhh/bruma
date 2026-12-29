import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { candidates } from '../../mac/executor/local-projects.mjs'

test('pr16: disabling a duplicate clone resolves its delivery conflict without forgetting its registered path', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-duplicates-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'projects'), settingsPath = join(home, 'settings.json')
  const settings = { projectsRoot: root, owners: ['alice'], exclude: [] }
  const main = join(root, 'main'), copy = join(root, 'copy')
  for (const [dir, origin] of [[main, 'https://github.com/Alice/Demo.git'], [copy, 'git@github.com:alice/demo.git']]) {
    mkdirSync(join(dir, '.bruma'), { recursive: true })
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' })
    git('init', '-q')
    git('remote', 'add', 'origin', origin)
    writeFileSync(join(dir, '.bruma/project.yml'), 'description: demo\n')
  }
  const first = await candidates(settings, settingsPath)
  assert.equal(first.length, 2)
  assert.ok(first.every(item => item.repo === 'alice/demo' && item.deliveryError))
  renameSync(join(copy, '.bruma/project.yml'), join(copy, '.bruma/project.yml.disabled'))
  const after = await candidates(settings, settingsPath)
  assert.deepEqual(after.map(item => item.path).sort(), [main, copy].sort())
  assert.ok(after.every(item => !item.deliveryError), 'Disabled copies must not prevent delivery from the active copy')
  const preview = await candidates(settings, settingsPath, copy)
  const selected = preview.find(item => item.path === copy)
  assert.ok(selected, 'The disabled copy must remain available for restoration preview')
  assert.ok(selected.deliveryError, 'Restoring the duplicate must report the conflict')
})
