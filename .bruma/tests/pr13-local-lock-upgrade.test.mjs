import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../../scripts/deploy-local.sh', import.meta.url))

test('连续热升级按锁文件内容安装依赖并识别同时间等长代码变更', t => {
  assert.ok(existsSync(script), '缺少本机发布脚本 scripts/deploy-local.sh')
  const home = mkdtempSync(join(tmpdir(), 'pr13 lock '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const src = join(home, 'src'), tools = join(home, 'tools'), share = join(home, 'share')
  const release = join(share, 'release'), prev = join(share, 'release.prev')
  const put = (file, text) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text, { mode: 0o755 })
    utimesSync(file, 1700000000, 1700000000)
  }
  const read = file => readFileSync(file, 'utf8').trim()
  put(join(tools, 'npm'), `#!/bin/bash
set -eu
mkdir -p node_modules
cp package-lock.json node_modules/installed
echo "npm $(cat package-lock.json)" >> "$HOME/events"
`)
  put(join(home, 'Library/LaunchAgents/io.github.nooobhh.bruma.plist'), 'installed')
  const code = v => put(join(src, 'bin/bruma.mjs'), `set -eu
root=$(dirname "$0")/..
echo "${v} $(cat "$root/VERSION") $(cat "$root/node_modules/installed") $*" >> "$HOME/events"
`)
  const run = commit => {
    put(join(home, 'events'), '')
    const result = spawnSync('/bin/bash', [script], {
      cwd: src, encoding: 'utf8', timeout: 15000,
      env: { HOME: home, PATH: `${tools}:/usr/bin:/bin`, BRUMA_SHARE: share, BRUMA_COMMIT: commit, BRUMA_NODE: '/bin/bash' },
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    return read(join(home, 'events')).split('\n')
  }
  code('v1')
  put(join(src, 'package-lock.json'), 'lock-A')
  put(join(src, 'removed.mjs'), 'obsolete')
  assert.deepEqual(run('aaa'), ['npm lock-A', 'v1 aaa lock-A hooks install', 'v1 aaa lock-A app install'])
  code('v2')
  rmSync(join(src, 'removed.mjs'))
  assert.deepEqual(run('bbb'), ['v2 bbb lock-A hooks install', 'v2 bbb lock-A app install'])
  assert.ok(!existsSync(join(release, 'removed.mjs')))
  assert.equal(read(join(prev, 'removed.mjs')), 'obsolete')
  assert.equal(read(join(prev, 'VERSION')), 'aaa')
  put(join(src, 'package-lock.json'), 'lock-B')
  assert.deepEqual(run('ccc'), ['npm lock-B', 'v2 ccc lock-B hooks install', 'v2 ccc lock-B app install'])
  assert.equal(read(join(release, 'node_modules/.bruma-lock')), 'lock-B')
  assert.equal(read(join(prev, 'node_modules/.bruma-lock')), 'lock-A')
  assert.equal(read(join(prev, 'VERSION')), 'bbb')
  assert.equal(read(join(release, 'VERSION')), 'ccc')
})
