import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

test('pr18 从中台切换到独立模式保存时删除旧字段且不丢失其他设置', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr18-cleanup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = fileURLToPath(new URL('../../mac/app/', import.meta.url))
  const mod = readFileSync(join(cwd, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)[1]
  const source = join(dir, 'probe.go')
  const overlay = join(dir, 'overlay.json')
  const path = join(dir, 'executor.json')
  const old = { owners: ['old-owner'], exclude: ['private'], production: ['prod-host'], confirmPaths: ['migrations/**'], evaluationBox: 'old-box' }
  const common = { worker: 'pr18-worker', host: 'pr18-mac', workRoot: dir, projectsRoot: dir, modelBaseURL: 'https://model.example', evaluate: [{ env: 'MODEL_KEY', model: 'reviewer' }], cicdEnabled: true }
  const custom = { nested: ['keep', 18], enabled: true }
  writeFileSync(path, JSON.stringify({ ...common, ...old, mode: 'hub', hub: 'http://127.0.0.1:4517', customMetadata: custom }), { mode: 0o600 })
  const input = { ...common, ...old, mode: 'standalone', projectsRoot: join(dir, 'new-projects'), owners: ['stale-form-owner'], evaluationBox: 'stale-form-box' }
  writeFileSync(source, `package main
import (
  "encoding/json"
  "os"
  b "${mod}/internal/bruma"
)
func main() {
  var input b.SettingsInput
  if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil { panic(err) }
  service := &b.DashboardService{SettingsPath: os.Args[1], Settings: b.Settings{Mode: "hub"}}
  if _, err := service.SaveSettings(input); err != nil { panic(err) }
  raw, err := os.ReadFile(os.Args[1]); if err != nil { panic(err) }
  os.Stdout.Write(raw)
}`)
  writeFileSync(overlay, JSON.stringify({ Replace: { [join(cwd, 'main.go')]: source } }))
  const result = spawnSync('go', ['run', '-overlay=' + overlay, 'main.go', path], { cwd, encoding: 'utf8', input: JSON.stringify(input), env: { ...process.env, GOPROXY: 'off' } })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  const saved = JSON.parse(result.stdout)
  assert.equal(saved.mode, 'standalone')
  assert.equal(saved.projectsRoot, input.projectsRoot)
  assert.equal(saved.worker, common.worker)
  assert.equal(saved.host, common.host)
  assert.equal(saved.workRoot, common.workRoot)
  assert.equal(saved.modelBaseURL, common.modelBaseURL)
  assert.equal(saved.evaluate[0].env, 'MODEL_KEY')
  assert.equal(saved.evaluate[0].model, 'reviewer')
  assert.deepEqual(saved.customMetadata, custom, '不能通过重建整个配置对象丢弃未知字段')
  for (const key of Object.keys(old)) {
    assert.equal(Object.hasOwn(saved, key), false, `独立模式必须删除 ${key}，而非写入旧值、空数组或 null`)
  }
})
