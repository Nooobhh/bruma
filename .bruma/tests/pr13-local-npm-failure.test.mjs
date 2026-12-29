import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../../scripts/deploy-local.sh', import.meta.url))

test('依赖重装中途失败不能破坏当前可用发布', t => {
  assert.ok(existsSync(script), '缺少本机发布脚本 scripts/deploy-local.sh')
  const home = mkdtempSync(join(tmpdir(), 'pr13 npm failure '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const src = join(home, 'checkout'), tools = join(home, 'tools'), share = join(home, 'share')
  const release = join(share, 'release')
  const put = (file, text) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text, { mode: 0o755 })
  }
  const oldCli = 'root=$(dirname "$0")/..\ntest -f "$root/node_modules/required-package/index.js" || exit 44\necho old-ready\n'
  put(join(release, 'VERSION'), 'old')
  put(join(release, 'bin/bruma.mjs'), oldCli)
  put(join(release, 'package-lock.json'), 'old-lock')
  put(join(release, 'node_modules/.bruma-lock'), 'old-lock')
  put(join(release, 'node_modules/required-package/index.js'), 'complete dependency')
  put(join(src, 'package-lock.json'), 'new-lock')
  put(join(src, 'bin/bruma.mjs'), 'echo new-cli-invoked > "$HOME/unexpected-activation"\n')
  put(join(tools, 'npm'), `#!/bin/bash
set -eu
[ "$1" = ci ] || exit 75
echo attempted > "$HOME/npm-attempt"
rm -rf node_modules
mkdir -p node_modules
echo incomplete > node_modules/partial
exit 76
`)
  const result = spawnSync('/bin/bash', [script], {
    cwd: src, encoding: 'utf8', timeout: 15000,
    env: { HOME: home, PATH: `${tools}:/usr/bin:/bin`, BRUMA_SHARE: share, BRUMA_COMMIT: 'new', BRUMA_NODE: '/bin/bash' },
  })
  assert.ifError(result.error)
  assert.notEqual(result.status, 0)
  assert.ok(existsSync(join(home, 'npm-attempt')), result.stderr)
  assert.ok(!existsSync(join(home, 'unexpected-activation')), '依赖未装好时不能启用新版 Hook')
  assert.ok(existsSync(join(release, 'VERSION')), '依赖安装失败后必须保留原发布版本文件')
  assert.equal(readFileSync(join(release, 'VERSION'), 'utf8').trim(), 'old', '不能把安装失败的版本标记为当前发布')
  assert.ok(existsSync(join(release, 'package-lock.json')), '必须保留原发布的依赖锁')
  assert.equal(readFileSync(join(release, 'package-lock.json'), 'utf8'), 'old-lock')
  assert.ok(existsSync(join(release, 'node_modules/.bruma-lock')), '必须恢复原发布的依赖安装标记')
  assert.equal(readFileSync(join(release, 'node_modules/.bruma-lock'), 'utf8'), 'old-lock')
  assert.ok(existsSync(join(release, 'node_modules/required-package/index.js')), '必须恢复原发布的完整依赖')
  assert.equal(readFileSync(join(release, 'node_modules/required-package/index.js'), 'utf8'), 'complete dependency')
  assert.ok(!existsSync(join(release, 'node_modules/partial')))
  const check = spawnSync('/bin/bash', [join(release, 'bin/bruma.mjs')], { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin:/bin' } })
  assert.equal(check.status, 0, check.stderr)
  assert.equal(check.stdout.trim(), 'old-ready')
})
