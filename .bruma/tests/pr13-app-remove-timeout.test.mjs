import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../../bin/bruma.mjs', import.meta.url))

test('app remove 服务持续加载到等待期限后失败并原样保留 plist', t => {
  const home = mkdtempSync(join(tmpdir(), 'pr13 remove timeout '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const tools = join(home, 'tools'), agent = join(home, 'Library/LaunchAgents/io.github.nooobhh.bruma.plist')
  const clock = join(home, 'clock.cjs')
  mkdirSync(tools)
  mkdirSync(dirname(agent), { recursive: true })
  writeFileSync(agent, 'still installed\n')
  writeFileSync(clock, `const fs = require('node:fs')
const path = require('node:path')
const expired = path.join(process.env.HOME, 'deadline-reached')
Object.defineProperty(globalThis.performance, 'now', {
  configurable: true,
  value: () => fs.existsSync(expired) ? 60000 : 0
})
`)
  writeFileSync(join(tools, 'launchctl'), `#!/bin/bash
set -eu
echo "$1" >> "$HOME/calls"
case "$1" in
  bootout) exit 0 ;;
  print)
    if [ -f "$HOME/first-query" ]; then
      echo expired > "$HOME/deadline-reached"
    else
      echo loaded > "$HOME/first-query"
    fi
    echo 'state = running'
    exit 0 ;;
  *) exit 90 ;;
esac
`, { mode: 0o755 })
  const result = spawnSync(process.execPath, ['--require', clock, cli, 'app', 'remove'], {
    encoding: 'utf8', timeout: 10000,
    env: { HOME: home, PATH: `${tools}:/usr/bin:/bin` },
  })
  assert.ifError(result.error)
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.deepEqual(readFileSync(join(home, 'calls'), 'utf8').trim().split('\n'), ['bootout', 'print', 'print'])
  assert.match(result.stdout + result.stderr, /超时/)
  assert.equal(readFileSync(agent, 'utf8'), 'still installed\n')
})
