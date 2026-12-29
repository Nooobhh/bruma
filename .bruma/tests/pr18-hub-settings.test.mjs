import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

test('pr18 中台保存和重新读取完整项目安全字段及自定义评估目标', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr18-hub-settings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = fileURLToPath(new URL('../../mac/app/', import.meta.url))
  const mod = readFileSync(join(cwd, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)[1]
  const source = join(dir, 'probe.go')
  const overlay = join(dir, 'overlay.json')
  const path = join(dir, 'executor.json')
  const fields = { owners: ['team-a', 'team-b'], exclude: ['archive', 'vendor'], production: ['prod-a', 'prod-b'], confirmPaths: ['db/migrations/**', 'deploy/**'], evaluationBox: 'custom-eval-box' }
  const input = { mode: 'hub', worker: 'pr18-worker', host: 'pr18-mac', hub: 'http://127.0.0.1:4517', workRoot: dir, projectsRoot: dir, modelBaseURL: 'https://model.example', evaluate: [{ env: 'MODEL_KEY', model: 'reviewer' }], ...fields }
  writeFileSync(path, JSON.stringify({ mode: 'standalone', owners: ['obsolete'], evaluationBox: 'obsolete' }), { mode: 0o600 })
  writeFileSync(source, `package main
import (
  "encoding/json"
  "os"
  b "${mod}/internal/bruma"
)
func main() {
  var input b.SettingsInput
  if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil { panic(err) }
  service := &b.DashboardService{SettingsPath: os.Args[1], Settings: b.Settings{Mode: "standalone"}}
  if _, err := service.SaveSettings(input); err != nil { panic(err) }
  reopened := &b.DashboardService{SettingsPath: os.Args[1], Settings: b.Settings{Mode: "hub"}}
  view, err := reopened.GetSettings(); if err != nil { panic(err) }
  json.NewEncoder(os.Stdout).Encode(view)
}`)
  writeFileSync(overlay, JSON.stringify({ Replace: { [join(cwd, 'main.go')]: source } }))
  const result = spawnSync('go', ['run', '-overlay=' + overlay, 'main.go', path], { cwd, encoding: 'utf8', input: JSON.stringify(input), env: { ...process.env, GOPROXY: 'off' } })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  const saved = JSON.parse(readFileSync(path, 'utf8'))
  const view = JSON.parse(result.stdout)
  for (const [label, value] of [['持久化配置', saved], ['重新读取设置', view]]) {
    assert.equal(value.mode, 'hub', `${label} 模式错误`)
    assert.equal(value.hub, input.hub, `${label} 中台地址错误`)
    assert.equal(value.projectsRoot, input.projectsRoot, `${label} 项目目录错误`)
    for (const [key, expected] of Object.entries(fields)) {
      assert.deepEqual(value[key], expected, `${label} 不应丢弃或重置 ${key}`)
    }
  }
})
