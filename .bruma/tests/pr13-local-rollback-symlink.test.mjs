import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../../scripts/deploy-local.sh', import.meta.url))

test('回滚不应使仅新版提供的已迁移技能软链失效', t => {
  assert.ok(existsSync(script), '缺少本机发布脚本 scripts/deploy-local.sh')
  const home = mkdtempSync(join(tmpdir(), 'pr13 skill rollback '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const src = join(home, 'dev'), share = join(home, 'share'), release = join(share, 'release')
  const tools = join(home, 'tools'), link = join(home, '.codex/skills/retro')
  const put = (file, text) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text, { mode: 0o755 })
  }
  put(join(tools, 'npm'), '#!/bin/bash\nmkdir -p node_modules\n')
  put(join(home, 'Library/LaunchAgents/io.github.nooobhh.bruma.plist'), 'installed')
  put(join(release, 'VERSION'), 'old')
  put(join(release, 'bin/bruma.mjs'), 'exit 0\n')
  put(join(release, 'package-lock.json'), 'same-lock')
  put(join(release, 'node_modules/.bruma-lock'), 'same-lock')
  put(join(src, 'package-lock.json'), 'same-lock')
  put(join(src, 'bin/bruma.mjs'), `if [ "$1" = app ]; then
  echo attempted > "$HOME/app-attempt"
  exit 23
fi
exit 0
`)
  put(join(src, 'skills/retro/SKILL.md'), 'working skill')
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(join(src, 'skills/retro'), link)
  assert.equal(readFileSync(join(link, 'SKILL.md'), 'utf8'), 'working skill')
  const result = spawnSync('/bin/bash', [script], {
    cwd: src, encoding: 'utf8', timeout: 15000,
    env: { HOME: home, PATH: `${tools}:/usr/bin:/bin`, BRUMA_SHARE: share, BRUMA_DEV: src, BRUMA_COMMIT: 'new', BRUMA_NODE: '/bin/bash' },
  })
  assert.ifError(result.error)
  assert.notEqual(result.status, 0)
  assert.ok(existsSync(join(home, 'app-attempt')), result.stderr)
  assert.ok(existsSync(join(release, 'VERSION')), '回滚后必须保留发布版本文件')
  assert.equal(readFileSync(join(release, 'VERSION'), 'utf8').trim(), 'old')
  assert.ok(!existsSync(join(release, 'skills/retro')), '旧版本不包含新增技能')
  assert.ok(existsSync(join(link, 'SKILL.md')), '升级前可用的技能不应在应用回滚后变成悬空软链')
  assert.equal(readFileSync(join(link, 'SKILL.md'), 'utf8'), 'working skill')
})
