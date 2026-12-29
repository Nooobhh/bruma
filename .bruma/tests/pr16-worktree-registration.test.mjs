import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localLook, verdict } from '../../mac/hooks/guard.mjs'

test('pr16: linked worktrees inherit their main repository registration and lose restrictions after unregister', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-worktree-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'projects'), main = join(root, 'demo'), linked = join(main, '.worktrees', 'topic')
  mkdirSync(main, { recursive: true })
  const git = (...args) => execFileSync('git', ['-C', main, '-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'initial')
  git('worktree', 'add', '-q', '--detach', linked, 'HEAD')
  const nested = join(linked, 'src')
  mkdirSync(nested)
  for (const registered of [true, false]) {
    const { look, remote } = localLook({ projects: root, owners: ['alice'], exclude: [] }, () => registered ? [{ path: main, delivery: false }] : [])
    for (const command of ['go build ./...', 'git commit -m bad', `git worktree add ${join(root, 'sibling')}`]) {
      assert.equal(Boolean(verdict(command, nested, look, remote)), registered, `${registered}: ${command}`)
    }
  }
})
