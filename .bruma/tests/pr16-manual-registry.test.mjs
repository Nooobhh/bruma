import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { candidates, projectPathFile } from '../../mac/executor/local-projects.mjs'

test('pr16: migration enrolls only configured repositories once and preserves disabled and manually saved paths', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-registry-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'projects'), settingsPath = join(home, 'settings.json')
  const settings = { projectsRoot: root, owners: ['alice'], exclude: ['private'] }
  const create = (path, config) => {
    mkdirSync(path, { recursive: true })
    execFileSync('git', ['-C', path, 'init', '-q'], { stdio: 'pipe' })
    execFileSync('git', ['-C', path, 'remote', 'add', 'origin', `https://github.com/alice/${path.split('/').at(-1)}.git`], { stdio: 'pipe' })
    if (config) {
      mkdirSync(join(path, '.bruma'))
      writeFileSync(join(path, '.bruma', config), 'description: migrated\n')
    }
    return path
  }
  const active = create(join(root, 'private', 'active'), 'project.yml')
  const disabled = create(join(root, 'paused'), 'project.yml.disabled')
  const manual = create(join(home, 'elsewhere', 'manual'), 'project.yml')
  create(join(root, 'not-configured'))
  create(join(root, 'depth', 'three', 'deep'), 'project.yml')
  mkdirSync(join(home, 'project-paths'))
  writeFileSync(projectPathFile(settingsPath, manual), manual)
  const paths = async () => (await candidates(settings, settingsPath)).map(item => item.path).sort()
  const expected = [active, disabled, manual].sort()
  assert.deepEqual(await paths(), expected)
  for (const dir of expected) {
    const file = projectPathFile(settingsPath, dir)
    assert.ok(existsSync(file), `Migration must persist the registry entry for ${dir}`)
    assert.equal(readFileSync(file, 'utf8'), dir)
  }
  const later = create(join(root, 'later'), 'project.yml')
  assert.deepEqual(await paths(), expected)
  assert.ok((await candidates(settings, settingsPath, later)).some(item => item.path === later))
  assert.equal(existsSync(projectPathFile(settingsPath, later)), false)
  assert.deepEqual(await paths(), expected)
})
