import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

test('pr18 独立模式优先读取本机文件并只通过 stdin 传递模型密钥', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr18-runtime-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = fileURLToPath(new URL('../../mac/app/', import.meta.url))
  const mod = readFileSync(join(cwd, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)[1]
  const source = join(dir, 'probe.go')
  const overlay = join(dir, 'overlay.json')
  const settingsPath = join(dir, 'executor.json')
  const secretsPath = join(dir, 'secrets.json')
  const legacyPath = join(dir, 'jev.env')
  const settings = { mode: 'standalone', worker: 'worker-pr18', host: 'mac-pr18', workRoot: dir, projectsRoot: dir, modelBaseURL: 'https://model.example', evaluate: [{ env: 'MODEL_KEY', model: 'reviewer' }] }
  writeFileSync(settingsPath, JSON.stringify(settings), { mode: 0o600 })
  writeFileSync(legacyPath, 'MODEL_KEY=pr18-legacy-secret\nJEV_API_KEY=pr18-hub-secret\nJEV_BASE_URL=https://legacy.example\n', { mode: 0o600 })
  writeFileSync(source, `package main
import (
  "encoding/json"
  "os"
  b "${mod}/internal/bruma"
)
func main() {
  raw, err := os.ReadFile(os.Args[1]); if err != nil { panic(err) }
  var input b.SettingsInput
  if err := json.Unmarshal(raw, &input); err != nil { panic(err) }
  settings := b.Settings{Mode: input.Mode, Evaluate: input.Evaluate}
  config := b.ModelConfig{Store: b.FileSecretStore{Path: os.Args[2]}, EnvFile: os.Args[3], Lookup: func(name string) string {
    if name == "MODEL_KEY" { return "pr18-lookup-secret" }; return ""
  }}
  service := &b.DashboardService{SettingsPath: os.Args[1], Settings: settings, Models: config}
  if _, err := service.SaveSettings(input); err != nil { panic(err) }
  rows := []map[string]any{}
  for i := 0; i < 2; i++ {
    if i == 1 {
      if err := service.SetSecret("MODEL_KEY", "pr18-file-secret"); err != nil { panic(err) }
    }
    view, err := service.GetSettings(); if err != nil { panic(err) }
    data, env, err := config.RuntimeInput(settings, []string{"PATH=/fixture/bin", "MODEL_KEY=pr18-lookup-secret", "UNRELATED=keep"})
    if err != nil { panic(err) }
    var launch any
    if err := json.Unmarshal(data, &launch); err != nil { panic(err) }
    rows = append(rows, map[string]any{"view": view, "env": env, "launch": launch})
  }
  json.NewEncoder(os.Stdout).Encode(rows)
}`)
  writeFileSync(overlay, JSON.stringify({ Replace: { [join(cwd, 'main.go')]: source } }))
  const result = spawnSync('go', ['run', '-overlay=' + overlay, 'main.go', settingsPath, secretsPath, legacyPath], { cwd, encoding: 'utf8', env: { ...process.env, GOPROXY: 'off' } })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  const rows = JSON.parse(result.stdout)
  assert.equal(rows.length, 2)
  const forbidden = /pr18-(?:lookup|file|legacy|hub)-secret/
  for (const [i, row] of rows.entries()) {
    const expected = i === 0 ? 'pr18-lookup-secret' : 'pr18-file-secret'
    assert.equal(row.view.secrets.models.MODEL_KEY, true, '设置页只需报告该账户已配置')
    assert.doesNotMatch(JSON.stringify(row.view), forbidden, '设置响应不能携带密钥值')
    assert.doesNotMatch(JSON.stringify(row.env), forbidden, '执行方环境不能继承密钥')
    assert.ok(row.env.includes('UNRELATED=keep'), '非敏感环境变量应保留')
    assert.ok(row.env.includes('PATH=/fixture/bin'))
    const launch = JSON.stringify(row.launch)
    assert.ok(launch.includes(`"MODEL_KEY":"${expected}"`), `第 ${i + 1} 次启动的密钥来源不正确`)
    assert.doesNotMatch(launch, /pr18-(legacy|hub)-secret|legacy\.example/, '独立模式不能读取中台 jev.env')
    if (i === 1) assert.equal(launch.includes('pr18-lookup-secret'), false, '本机值必须覆盖 Lookup')
  }
  assert.doesNotMatch(readFileSync(settingsPath, 'utf8'), forbidden, 'executor.json 不能保存任何密钥')
  assert.equal(JSON.parse(readFileSync(secretsPath, 'utf8')).MODEL_KEY, 'pr18-file-secret')
})
