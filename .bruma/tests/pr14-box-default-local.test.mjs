import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'

test('pr14 未指定机器时从已提交快照在本机运行且忽略旧 BOXCI_BOX', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr14-default-box-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  mkdirSync(join(repo, '.bruma'))
  const env = { ...process.env, HOME: root, BOXCI_HOME: join(root, 'cache'), BOXCI_BOX: 'legacy-remote', PATH: root + delimiter + process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'BRUMA_RUN_DIR', 'BRUMA_CONFIG_REVISION']) delete env[key]
  const opts = { cwd: repo, env, encoding: 'utf8', timeout: 20000 }
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=pr14', '-c', 'user.email=pr14@example.invalid', '-c', 'commit.gpgsign=false', ...args], opts)
    assert.equal(r.status, 0, r.stderr)
  }
  writeFileSync(join(root, 'instabox'), '#!/bin/sh\ntouch "$HOME/remote-called"\nexit 1\n', { mode: 0o755 })
  git('init', '-q')
  writeFileSync(join(repo, 'marker.txt'), 'committed')
  git('add', 'marker.txt')
  git('commit', '-qm', 'initial snapshot')
  writeFileSync(join(repo, 'marker.txt'), 'uncommitted')
  const config = join(repo, '.bruma/project.yml')
  writeFileSync(config, JSON.stringify({ description: 'default local', ci: { stages: { test: 'test "$(cat marker.txt)" = committed', build: 'test ! -e .bruma/project.yml' } } }))
  const entry = fileURLToPath(new URL('../../bin/boxci.mjs', import.meta.url))
  const r = spawnSync(process.execPath, [entry, 'run', 'test', 'build', '--config', config], opts)
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /在本机：全部通过/)
  assert.equal(existsSync(join(root, 'remote-called')), false)
})
