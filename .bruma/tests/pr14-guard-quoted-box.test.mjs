import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('pr14 Hook 对合法 YAML 引号形式的机器键与普通机器键采用相同规则', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr14-quoted-box-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }
  execFileSync('git', ['-C', root, 'init', '-q'], { env })
  mkdirSync(join(root, '.bruma'))
  const config = join(root, '.bruma/project.yml')
  const guard = fileURLToPath(new URL('../../mac/hooks/guard.mjs', import.meta.url))
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: root })
  for (const key of ['box', '"box"', "'box'"]) {
    writeFileSync(config, `description: sample\nci:\n  ${key}: remote-machine\n  stages:\n    test: npm test\n`)
    const r = spawnSync(process.execPath, [guard], { cwd: root, env, input, encoding: 'utf8', timeout: 15000 })
    assert.equal(r.status, 2, `机器键 ${key} 应识别为远端：${r.stderr} ${r.stdout}`)
    assert.match(r.stderr + r.stdout, /boxci run/)
  }
})
