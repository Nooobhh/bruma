import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('pr14 Hook 行内配置不能把嵌套 env.box 误认为项目执行机器', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr14-nested-box-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }
  execFileSync('git', ['-C', root, 'init', '-q'], { env })
  mkdirSync(join(root, '.bruma'))
  const config = join(root, '.bruma/project.yml')
  const guard = fileURLToPath(new URL('../../mac/hooks/guard.mjs', import.meta.url))
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: root })
  const check = (source, expected) => {
    writeFileSync(config, 'description: sample\n' + source + '\n')
    const r = spawnSync(process.execPath, [guard], { cwd: root, env, input, encoding: 'utf8', timeout: 15000 })
    assert.equal(r.status, expected, `${source}: ${r.stderr} ${r.stdout}`)
  }
  check('ci: { env: { box: local }, box: remote-machine, stages: { test: npm test } }', 2)
  check('ci: { env: { box: remote-machine }, stages: { test: npm test } }', 0)
})
