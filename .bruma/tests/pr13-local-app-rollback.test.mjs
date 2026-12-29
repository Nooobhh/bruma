import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../../scripts/deploy-local.sh', import.meta.url))

test('应用热换失败后完整恢复旧发布并用旧代码重新安装 Hook 和应用', t => {
  assert.ok(existsSync(script), '缺少本机发布脚本 scripts/deploy-local.sh')
  const home = mkdtempSync(join(tmpdir(), 'pr13 rollback '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const src = join(home, 'checkout'), tools = join(home, 'tools'), share = join(home, 'share')
  const release = join(share, 'release'), prev = join(share, 'release.prev')
  const put = (file, text) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text, { mode: 0o755 })
    utimesSync(file, 1700000000, 1700000000)
  }
  const read = path => readFileSync(path, 'utf8').trim()
  const cli = version => `set -eu
root=$(dirname "$0")/..
version=${version}
echo "$version $(cat "$root/VERSION") $(cat "$root/node_modules/installed") $*" >> "$HOME/events"
if [ "$1" = hooks ]; then echo "$version" > "$HOME/active-hook"; fi
if [ "$1" = app ]; then
  [ "$version" != v2 ] || exit 31
  echo "$version" > "$HOME/active-app"
fi
`
  put(join(home, 'events'), '')
  put(join(tools, 'npm'), '#!/bin/bash\nset -eu\nmkdir -p node_modules\ncp package-lock.json node_modules/installed\n')
  put(join(home, 'Library/LaunchAgents/io.github.nooobhh.bruma.plist'), 'installed')
  put(join(release, 'bin/bruma.mjs'), cli('v1'))
  put(join(release, 'VERSION'), 'old\n')
  put(join(release, 'old-only'), 'keep')
  for (const file of ['package-lock.json', 'node_modules/.bruma-lock', 'node_modules/installed']) put(join(release, file), 'lock1')
  put(join(src, 'bin/bruma.mjs'), cli('v2'))
  put(join(src, 'package-lock.json'), 'lock2')
  put(join(src, 'new-only'), 'discard')
  const result = spawnSync('/bin/bash', [script], {
    cwd: src, encoding: 'utf8', timeout: 15000,
    env: { HOME: home, PATH: `${tools}:/usr/bin:/bin`, BRUMA_SHARE: share, BRUMA_COMMIT: 'new', BRUMA_NODE: '/bin/bash' },
  })
  assert.ifError(result.error)
  assert.notEqual(result.status, 0, '升级失败必须向 CD 返回失败，即使回滚成功')
  assert.deepEqual(read(join(home, 'events')).split('\n'), [
    'v2 new lock2 hooks install', 'v2 new lock2 app install',
    'v1 old lock1 hooks install', 'v1 old lock1 app install',
  ], result.stderr)
  assert.ok(existsSync(join(home, 'active-hook')), '回滚必须重新安装旧版 Hook')
  assert.ok(existsSync(join(home, 'active-app')), '回滚必须重新安装旧版应用')
  assert.equal(read(join(home, 'active-hook')), 'v1')
  assert.equal(read(join(home, 'active-app')), 'v1')
  for (const dir of [release, prev]) {
    assert.ok(existsSync(join(dir, 'VERSION')), `缺少回滚版本文件：${dir}`)
    assert.equal(read(join(dir, 'VERSION')), 'old')
    assert.equal(readFileSync(join(dir, 'bin/bruma.mjs'), 'utf8'), cli('v1'))
    assert.equal(read(join(dir, 'old-only')), 'keep')
    assert.ok(!existsSync(join(dir, 'new-only')))
    for (const file of ['package-lock.json', 'node_modules/.bruma-lock', 'node_modules/installed']) assert.equal(read(join(dir, file)), 'lock1')
  }
})
