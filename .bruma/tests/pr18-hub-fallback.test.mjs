import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

test('pr18 中台逐账户回退 jev.env 且本机网关密钥优先', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr18-hub-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = fileURLToPath(new URL('../../mac/app/', import.meta.url))
  const mod = readFileSync(join(cwd, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)[1]
  const source = join(dir, 'probe.go')
  const overlay = join(dir, 'overlay.json')
  const secrets = join(dir, 'secrets.json')
  const legacy = join(dir, 'jev.env')
  writeFileSync(legacy, 'JEV_BASE_URL=https://legacy.example\nJEV_API_KEY=fixture-legacy-gateway\nMODEL_KEY=fixture-legacy-model\nCRITIC_MODEL=legacy-critic\n', { mode: 0o600 })
  writeFileSync(source, `package main
import (
  "encoding/json"
  "os"
  b "${mod}/internal/bruma"
)
func main() {
  store := b.FileSecretStore{Path: os.Args[1]}
  config := b.ModelConfig{Store: store, EnvFile: os.Args[2], Lookup: func(string) string { return "" }}
  settings := b.Settings{Mode: "hub", Evaluate: []b.EvaluationModel{{Env: "MODEL_KEY", Model: "reviewer"}}}
  rows := []map[string]any{}
  for i := 0; i < 3; i++ {
    if i == 1 { if err := store.Set("JEV_API_KEY", "fixture-local-gateway"); err != nil { panic(err) } }
    if i == 2 { if err := store.Set("MODEL_KEY", "fixture-local-model"); err != nil { panic(err) } }
    data, env, err := config.RuntimeInput(settings, []string{"PATH=/fixture/bin", "JEV_API_KEY=fixture-inherited-gateway", "MODEL_KEY=fixture-inherited-model"})
    if err != nil { panic(err) }
    var launch any
    if err := json.Unmarshal(data, &launch); err != nil { panic(err) }
    rows = append(rows, map[string]any{"launch": launch, "env": env})
  }
  json.NewEncoder(os.Stdout).Encode(rows)
}`)
  writeFileSync(overlay, JSON.stringify({ Replace: { [join(cwd, 'main.go')]: source } }))
  const result = spawnSync('go', ['run', '-overlay=' + overlay, 'main.go', secrets, legacy], { cwd, encoding: 'utf8', env: { ...process.env, GOPROXY: 'off' } })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  const rows = JSON.parse(result.stdout)
  assert.equal(rows.length, 3)
  for (const [i, row] of rows.entries()) {
    const launch = JSON.stringify(row.launch)
    const gateway = i === 0 ? 'fixture-legacy-gateway' : 'fixture-local-gateway'
    const model = i < 2 ? 'fixture-legacy-model' : 'fixture-local-model'
    assert.ok(launch.includes(`"JEV_API_KEY":"${gateway}"`), `第 ${i + 1} 次读取网关密钥来源错误`)
    assert.ok(launch.includes(`"MODEL_KEY":"${model}"`), `第 ${i + 1} 次读取模型密钥来源错误`)
    assert.ok(launch.includes('https://legacy.example'), '应继续读取中台旧网关地址')
    assert.doesNotMatch(JSON.stringify(row.env), /fixture-(legacy|local|inherited)-(gateway|model)/, '中台密钥不能出现在执行方环境中')
    if (i > 0) assert.equal(launch.includes('fixture-legacy-gateway'), false)
    if (i === 2) assert.equal(launch.includes('fixture-legacy-model'), false)
  }
  assert.deepEqual(JSON.parse(readFileSync(secrets, 'utf8')), { JEV_API_KEY: 'fixture-local-gateway', MODEL_KEY: 'fixture-local-model' })
})
