import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('pr14 Hook 按项目默认本机和显式远端区分全量测试并保留整仓构建限制', t => {
  const root = mkdtempSync(join(tmpdir(), 'pr14-guard-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' }
  execFileSync('git', ['-C', root, 'init', '-q'], { env })
  mkdirSync(join(root, '.bruma'))
  const config = join(root, '.bruma/project.yml')
  const guard = fileURLToPath(new URL('../../mac/hooks/guard.mjs', import.meta.url))
  const check = (command, code) => {
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root })
    const r = spawnSync(process.execPath, [guard], { cwd: root, env, input, encoding: 'utf8', timeout: 15000 })
    assert.equal(r.status, code, `${command}: ${r.stderr} ${r.stdout}`)
    return r.stderr + r.stdout
  }
  for (const machine of ['', '  box: worker\n', '  box: local\n']) {
    writeFileSync(config, `description: sample\nci:\n${machine}  stages:\n    test: npm test\n    build: npm run build\n`)
    check('npm test', 0)
    check('npm run build', 0)
    assert.match(check('go test ./...', 2), /--box/)
  }
  writeFileSync(config, 'description: sample\nci:\n  box: remote-machine\n  local: [test]\n  stages:\n    test: npm test\n    build: npm run build\n')
  check('npm test', 0)
  assert.match(check('npm run build', 2), /boxci run/)
})
