import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { agentPath } from '../../mac/cli/app.mjs'

const script = fileURLToPath(new URL('../../scripts/deploy-local.sh', import.meta.url))
const read = file => readFileSync(file, 'utf8').trim()
const npm = 'ci --omit=dev --no-audit --no-fund'
function put(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, { mode: 0o755 })
}

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'local cd-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const src = join(home, 'source'), bin = join(home, 'tools'), log = join(home, 'calls')
  const share = join(home, 'share'), release = join(share, 'release'), dev = join(home, 'dev')
  const fake = (name, body) => put(join(bin, name), `#!/bin/bash\nset -eu\n${body}\n`)
  fake('npm', `printf '%s\\n' "$*" >> "$HOME/calls"; mkdir -p node_modules; cp package-lock.json node_modules/installed`)
  fake('test-node', `exec bash "$@"`)
  fake('ssh', 'exit 99')
  put(join(home, '.config/bruma/deploy.env'), 'exit 98')
  const code = version => put(join(src, 'bin/bruma.mjs'), `
    set -eu
    commit=$(<"$(dirname "$0")/../VERSION")
    printf '%s %s %s\\n' '${version}' "$commit" "$*" >> "$HOME/calls"
    if [ "$1" = app ] && [ "$commit" = bad ]; then exit 1; fi`)
  code('v1')
  put(join(src, 'package-lock.json'), 'lock1')
  const run = (commit, expected = 0) => {
    put(log, '')
    const result = spawnSync('bash', [script], {
      cwd: src, encoding: 'utf8', timeout: 15000,
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, BRUMA_NODE: join(bin, 'test-node'), BRUMA_SHARE: share, BRUMA_DEV: dev, BRUMA_COMMIT: commit },
    })
    assert.equal(result.status, expected, result.error?.message ?? result.stderr)
    return read(log).split('\n')
  }
  return { home, src, dev, release, prev: join(share, 'release.prev'), code, run }
}

test('本机发布：首次不建备份，不擅装应用；再次同步删除旧文件，只有锁变化才装依赖', t => {
  const { home, src, dev, release, prev, code, run } = sandbox(t)
  const dirs = ['.local/bin', '.claude/skills', '.config/alma/skills', '.codex/skills', '.agents/skills']
  for (const dir of dirs) {
    mkdirSync(join(home, dir), { recursive: true })
    symlinkSync(join(dev, 'bin/bruma.mjs'), join(home, dir, 'bruma'))
    symlinkSync(join(src, 'bin/bruma.mjs'), join(home, dir, 'other'))
  }
  const excluded = ['.git', 'node_modules', '.runtime', '.codegraph', 'docs/specs']
  for (const dir of excluded) put(join(src, dir, 'skip'), 'skip')
  put(join(src, 'obsolete'), 'old')
  assert.deepEqual(run('one'), [npm, 'v1 one hooks install'])
  assert.ok(!existsSync(prev)); assert.equal(read(join(release, 'VERSION')), 'one')
  for (const dir of excluded) assert.ok(!existsSync(join(release, dir, 'skip')))
  for (const dir of dirs) {
    assert.equal(readlinkSync(join(home, dir, 'bruma')), join(release, 'bin/bruma.mjs'))
    assert.equal(readlinkSync(join(home, dir, 'other')), join(src, 'bin/bruma.mjs'))
  }
  rmSync(join(src, 'obsolete')); code('v2')
  assert.deepEqual(run('two'), ['v2 two hooks install'])
  assert.ok(!existsSync(join(release, 'obsolete')))
  assert.equal(read(join(prev, 'obsolete')), 'old')
  assert.equal(read(join(prev, 'VERSION')), 'one')
  put(join(src, 'package-lock.json'), 'lock2')
  assert.deepEqual(run('new'), [npm, 'v2 new hooks install'])
  assert.equal(read(join(release, 'node_modules/.bruma-lock')), 'lock2')
  assert.equal(read(join(prev, 'VERSION')), 'two')
})

test('本机发布：已装应用就热换，失败恢复上一版代码、依赖、版本并重装旧 hook 和应用', t => {
  const { home, src, release, prev, code, run } = sandbox(t)
  put(agentPath(home), '')
  assert.deepEqual(run('old'), [npm, 'v1 old hooks install', 'v1 old app install'])
  code('v2'); put(join(src, 'package-lock.json'), 'lock2'); put(join(src, 'only-new'), '')
  assert.deepEqual(run('bad', 1), [npm, 'v2 bad hooks install', 'v2 bad app install', 'v1 old hooks install', 'v1 old app install'])
  for (const dir of [release, prev]) {
    assert.equal(read(join(dir, 'VERSION')), 'old')
    for (const file of ['package-lock.json', 'node_modules/.bruma-lock', 'node_modules/installed']) assert.equal(read(join(dir, file)), 'lock1')
    assert.ok(!existsSync(join(dir, 'only-new')))
  }
})
