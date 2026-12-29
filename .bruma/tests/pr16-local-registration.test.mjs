import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changeProject } from '../../mac/cli/worker.mjs'
import { candidates, projectPathFile } from '../../mac/executor/local-projects.mjs'

test('pr16: local-only registration and unregister retain a deep project path without contacting GitHub', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-local-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const original = process.env
  process.env = { ...original, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_GLOBAL: join(home, '.gitconfig') }
  t.after(() => { process.env = original })
  const root = join(home, 'projects'), dir = join(home, 'outside', 'nested', 'local'), settingsPath = join(home, 'settings.json')
  const settings = { projectsRoot: root, owners: ['alice'], exclude: [] }
  mkdirSync(root)
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'pipe' })
  writeFileSync(join(dir, '.gitignore'), '.bruma/\n')
  let queries = 0
  const gh = async () => { queries++; throw new Error('GitHub must not be needed') }
  let registered
  await assert.doesNotReject(async () => {
    registered = await changeProject(settings, 'register', dir, { settingsPath, gh, integration: 'none', description: 'local' })
  }, 'A local-only project outside the root must be registerable without GitHub')
  assert.equal(registered.registered, true)
  const pathFile = projectPathFile(settingsPath, dir)
  assert.ok(existsSync(pathFile), 'Registration must persist the external project path')
  assert.equal(readFileSync(pathFile, 'utf8'), dir)
  const active = join(dir, '.bruma/project.yml')
  const disabled = join(dir, '.bruma/project.yml.disabled')
  assert.ok(existsSync(active), 'Registration must create the local project configuration')
  const source = readFileSync(active, 'utf8')
  let removed
  await assert.doesNotReject(async () => {
    removed = await changeProject(settings, 'unregister', dir, { settingsPath, gh })
  }, 'Local-only unregister must not require GitHub')
  assert.equal(removed.registered, false)
  assert.equal(existsSync(active), false)
  assert.ok(existsSync(disabled), 'Unregister must preserve the disabled configuration')
  assert.equal(readFileSync(disabled, 'utf8'), source)
  assert.ok(existsSync(pathFile), 'Unregister must retain the project path in the persistent registry')
  assert.equal(readFileSync(pathFile, 'utf8'), dir)
  assert.deepEqual((await candidates(settings, settingsPath)).map(item => item.path), [dir])
  let restored
  await assert.doesNotReject(async () => {
    restored = await changeProject(settings, 'register', dir, { settingsPath, gh })
  }, 'Restoring the disabled local project must not require GitHub')
  assert.equal(restored.registered, true)
  assert.ok(existsSync(active), 'Restoring registration must restore the active configuration')
  assert.equal(readFileSync(active, 'utf8'), source)
  assert.equal(queries, 0)
})
