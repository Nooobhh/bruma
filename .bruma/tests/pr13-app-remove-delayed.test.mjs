import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../../bin/bruma.mjs', import.meta.url))

test('app remove 等到连续两次仍加载之后的明确卸载才删除 plist', t => {
  const home = mkdtempSync(join(tmpdir(), 'pr13 delayed remove '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const tools = join(home, 'tools'), agent = join(home, 'Library/LaunchAgents/io.github.nooobhh.bruma.plist')
  mkdirSync(tools)
  mkdirSync(dirname(agent), { recursive: true })
  writeFileSync(agent, 'original launch agent')
  writeFileSync(join(tools, 'launchctl'), `#!/bin/bash
set -eu
agent="$HOME/Library/LaunchAgents/io.github.nooobhh.bruma.plist"
[ -f "$agent" ] || exit 91
echo "$1 $2" >> "$HOME/calls"
case "$1" in
  bootout) echo 0 > "$HOME/polls"; exit 0 ;;
  print)
    n=$(cat "$HOME/polls")
    n=$((n + 1))
    echo "$n" > "$HOME/polls"
    if [ "$n" -le 2 ]; then echo 'state = terminating'; exit 0; fi
    if [ "$n" -eq 3 ]; then exit 113; fi
    exit 92 ;;
  *) exit 93 ;;
esac
`, { mode: 0o755 })
  const result = spawnSync(process.execPath, [cli, 'app', 'remove'], {
    encoding: 'utf8', timeout: 10000,
    env: { HOME: home, PATH: `${tools}:/usr/bin:/bin` },
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  const calls = readFileSync(join(home, 'calls'), 'utf8').trim().split('\n')
  const target = calls[0].slice('bootout '.length)
  assert.match(target, /io\.github\.nooobhh\.bruma$/)
  assert.deepEqual(calls, [`bootout ${target}`, `print ${target}`, `print ${target}`, `print ${target}`])
  assert.equal(readFileSync(join(home, 'polls'), 'utf8').trim(), '3')
  assert.ok(!existsSync(agent), '确认卸载后必须删除 LaunchAgent')
})
