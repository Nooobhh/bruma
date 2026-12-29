import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../../scripts/deploy-local.sh', import.meta.url))

test('首次本机发布只迁移可用的开发软链且不安装未启用的应用', t => {
  assert.ok(existsSync(script), '缺少本机发布脚本 scripts/deploy-local.sh')
  const home = mkdtempSync(join(tmpdir(), 'pr13 first install '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const src = join(home, 'checkout'), dev = join(home, 'Project/bruma'), tools = join(home, 'tools')
  const release = join(home, '.local/share/bruma/release')
  const put = (path, text) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text, { mode: 0o755 })
  }
  const fake = (name, body) => put(join(tools, name), '#!/bin/bash\nset -eu\n' + body + '\n')
  fake('git', '[ "$*" = "rev-parse HEAD" ] || exit 81; echo 052258f')
  fake('npm', 'echo "npm $*" >> "$HOME/events"; mkdir -p node_modules')
  fake('node', 'exec /bin/bash "$@"')
  fake('ssh', 'echo ssh >> "$HOME/events"; exit 82')
  put(join(home, '.config/bruma/deploy.env'), 'exit 83')
  put(join(home, 'events'), '')
  put(join(src, 'bin/bruma.mjs'), 'set -eu\necho "$*" >> "$HOME/events"\n')
  put(join(src, 'skills/bruma/SKILL.md'), 'published skill')
  put(join(src, 'package-lock.json'), 'production-lock')
  put(join(src, 'VERSION'), 'stale checkout version')
  put(join(dev, 'bin/bruma.mjs'), 'development cli')
  put(join(dev, 'skills/bruma/SKILL.md'), 'development skill')
  put(join(dev, 'skills/private/SKILL.md'), 'private skill')
  const other = join(home, 'Project/bruma-other/skills/bruma')
  put(join(other, 'SKILL.md'), 'unrelated')
  const excluded = ['.git', 'node_modules', '.runtime', '.codegraph', 'docs/specs']
  for (const dir of excluded) put(join(src, dir, 'local-only'), 'not for release')
  const bin = join(home, '.local/bin')
  mkdirSync(bin, { recursive: true })
  symlinkSync(join(dev, 'bin/bruma.mjs'), join(bin, 'bruma'))
  put(join(bin, 'ordinary'), 'user-owned file')
  const skillDirs = ['.claude/skills', '.config/alma/skills', '.codex/skills', '.agents/skills']
  for (const dir of skillDirs) {
    const path = join(home, dir)
    mkdirSync(path, { recursive: true })
    symlinkSync(join(dev, 'skills/bruma'), join(path, 'bruma'))
    symlinkSync(join(dev, 'skills/private'), join(path, 'private'))
    symlinkSync(other, join(path, 'unrelated'))
  }
  const result = spawnSync('/bin/bash', [script], {
    cwd: src, encoding: 'utf8', timeout: 15000,
    env: { HOME: home, PATH: `${tools}:/usr/bin:/bin` },
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  assert.deepEqual(readFileSync(join(home, 'events'), 'utf8').trim().split('\n'), ['npm ci --omit=dev --no-audit --no-fund', 'hooks install'])
  assert.equal(readFileSync(join(release, 'VERSION'), 'utf8').trim(), '052258f')
  assert.ok(!existsSync(join(home, '.local/share/bruma/release.prev')))
  assert.equal(readlinkSync(join(bin, 'bruma')), join(release, 'bin/bruma.mjs'))
  assert.equal(readFileSync(join(bin, 'ordinary'), 'utf8'), 'user-owned file')
  for (const dir of skillDirs) {
    assert.equal(readlinkSync(join(home, dir, 'bruma')), join(release, 'skills/bruma'))
    assert.equal(readFileSync(join(home, dir, 'bruma/SKILL.md'), 'utf8'), 'published skill')
    assert.equal(readlinkSync(join(home, dir, 'private')), join(dev, 'skills/private'))
    assert.equal(readlinkSync(join(home, dir, 'unrelated')), other)
  }
  for (const dir of excluded) assert.ok(!existsSync(join(release, dir, 'local-only')), dir)
})
