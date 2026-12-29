import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../../bin/bruma.mjs', import.meta.url))

test('app remove 查询异常不能被当作服务已经卸载', t => {
  const home = mkdtempSync(join(tmpdir(), 'pr13 query error '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const tools = join(home, 'tools'), agent = join(home, 'Library/LaunchAgents/io.github.nooobhh.bruma.plist')
  mkdirSync(tools)
  mkdirSync(dirname(agent), { recursive: true })
  const original = '<?xml version="1.0"?><plist><dict/></plist>\n'
  writeFileSync(agent, original)
  writeFileSync(join(tools, 'launchctl'), `#!/bin/bash
set -eu
echo "$1" >> "$HOME/calls"
case "$1" in
  bootout) exit 0 ;;
  print) echo 'Input/output error' >&2; exit 5 ;;
  *) exit 90 ;;
esac
`, { mode: 0o755 })
  const result = spawnSync(process.execPath, [cli, 'app', 'remove'], {
    encoding: 'utf8', timeout: 10000,
    env: { HOME: home, PATH: `${tools}:/usr/bin:/bin` },
  })
  assert.ifError(result.error)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.deepEqual(readFileSync(join(home, 'calls'), 'utf8').trim().split('\n'), ['bootout', 'print'])
  assert.equal(readFileSync(agent, 'utf8'), original, '查询失败必须原样保留 plist')
  assert.match(result.stdout + result.stderr, /launchctl print/)
  assert.match(result.stdout + result.stderr, /io\.github\.nooobhh\.bruma/)
})
