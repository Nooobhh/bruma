import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localLook, verdict } from '../../mac/hooks/guard.mjs'

test('pr16: standalone build commit and worktree policies follow registration rather than project location or delivery status', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pr16-hooks-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'projects'), inside = join(root, 'ordinary'), outside = join(home, 'manual')
  for (const path of [inside, outside]) mkdirSync(join(path, '.git'), { recursive: true })
  const rows = [{ path: outside, delivery: false }]
  const commands = ['go build ./...', 'git commit -m bad', 'git worktree add ../sibling']
  const { look, remote } = localLook({ projects: root, owners: ['alice'], exclude: [] }, () => rows)
  for (const command of commands) {
    assert.equal(verdict(command, inside, look, remote), null, `unregistered: ${command}`)
    assert.ok(verdict(command, outside, look, remote), `registered: ${command}`)
  }
  assert.equal(verdict('git commit -m "feat: add widget"', outside, look, remote), null)
  assert.equal(verdict('git worktree add .worktrees/topic', outside, look, remote), null)
})
