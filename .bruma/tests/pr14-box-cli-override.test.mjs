import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'

test('pr14 CLI 指定机器覆盖项目远端及 local 豁免且本机别名强制本机', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr14-override-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  mkdirSync(join(repo, '.bruma'))
  const env = { ...process.env, HOME: root, BOXCI_HOME: join(root, 'cache'), BOXCI_BOX: 'legacy', PATH: root + delimiter + process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'BRUMA_RUN_DIR', 'BRUMA_CONFIG_REVISION']) delete env[key]
  const opts = { cwd: repo, env, encoding: 'utf8', timeout: 20000 }
  for (const args of [['init', '-q'], ['commit', '--allow-empty', '-qm', 'initial']]) {
    const r = spawnSync('git', ['-c', 'user.name=pr14', '-c', 'user.email=pr14@example.invalid', '-c', 'commit.gpgsign=false', ...args], opts)
    assert.equal(r.status, 0, r.stderr)
  }
  writeFileSync(join(root, 'instabox'), '#!/bin/sh\necho "pr14-machine $*" >&2\nexit 1\n', { mode: 0o755 })
  const config = join(repo, '.bruma/project.yml')
  writeFileSync(config, JSON.stringify({ description: 'routing', ci: { box: 'project-machine', local: ['test'], stages: { test: 'echo tested', build: 'echo built' } } }))
  const entry = fileURLToPath(new URL('../../bin/boxci.mjs', import.meta.url))
  const run = (...args) => spawnSync(process.execPath, [entry, 'run', ...args, '--config', config], opts)
  const remote = (machine, ...args) => {
    const r = run(...args)
    assert.equal(r.status, 75, r.stderr + r.stdout)
    assert.ok(r.stderr.includes(`pr14-machine get ${machine} --json`), r.stderr)
  }
  const local = (...args) => {
    const r = run(...args)
    assert.equal(r.status, 0, r.stderr + r.stdout)
    assert.match(r.stdout, /在本机：全部通过/)
  }
  local('test')
  remote('project-machine', 'test', 'build')
  remote('cli-machine', 'test', '--box', 'cli-machine')
  remote('cli-machine', 'build', '--box', 'cli-machine')
  local('build', '--box', 'worker')
  local('test', 'build', '--box', 'local')
})
