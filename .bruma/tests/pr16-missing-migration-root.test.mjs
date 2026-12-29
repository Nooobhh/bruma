import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { candidates } from '../../mac/executor/local-projects.mjs'

test('pr16: first scan while the configured project volume is unavailable does not permanently consume migration', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-volume-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'mounted-projects'), settingsPath = join(home, 'settings.json')
  const settings = { projectsRoot: root, owners: ['alice'], exclude: [] }
  assert.deepEqual(await candidates(settings, settingsPath), [])
  const restored = join(root, 'existing')
  mkdirSync(join(restored, '.bruma'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', restored, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/alice/existing.git')
  writeFileSync(join(restored, '.bruma/project.yml'), 'description: existing\n')
  assert.deepEqual((await candidates(settings, settingsPath)).map(item => item.path), [restored], 'The first successful scan must migrate the existing project')
})
