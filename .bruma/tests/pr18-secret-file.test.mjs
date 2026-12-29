import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

test('pr18 本机密钥轮换原子替换文件并保留其他账户', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr18-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = fileURLToPath(new URL('../../mac/app/', import.meta.url))
  const mod = readFileSync(join(cwd, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)[1]
  const source = join(dir, 'probe.go')
  const overlay = join(dir, 'overlay.json')
  const path = join(dir, 'share', 'bruma', 'secrets.json')
  writeFileSync(source, `package main
import (
  "encoding/json"
  "os"
  b "${mod}/internal/bruma"
)
func main() {
  store := b.FileSecretStore{Path: os.Args[1]}
  initial, err := store.Get("MODEL_KEY")
  if err != nil { panic(err) }
  _, statErr := os.Stat(os.Args[1])
  if err := store.Set("MODEL_KEY", "first-value"); err != nil { panic(err) }
  first, err := os.Stat(os.Args[1]); if err != nil { panic(err) }
  if err := store.Set("JEV_API_KEY", "gateway-value"); err != nil { panic(err) }
  second, err := os.Stat(os.Args[1]); if err != nil { panic(err) }
  if err := os.Chmod(os.Args[1], 0644); err != nil { panic(err) }
  if err := store.Set("MODEL_KEY", os.Args[2]); err != nil { panic(err) }
  last, err := os.Stat(os.Args[1]); if err != nil { panic(err) }
  value, err := store.Get("MODEL_KEY"); if err != nil { panic(err) }
  json.NewEncoder(os.Stdout).Encode(map[string]any{
    "initial": initial, "readOnly": os.IsNotExist(statErr),
    "firstMode": first.Mode().Perm(), "secondMode": second.Mode().Perm(),
    "replaced": !os.SameFile(first, second) && !os.SameFile(second, last),
    "roundTrip": value == os.Args[2],
  })
}`)
  writeFileSync(overlay, JSON.stringify({ Replace: { [join(cwd, 'main.go')]: source } }))
  const replacement = 'fixture-密钥-"quoted"-\\path\nsecond-line'
  const result = spawnSync('go', ['run', '-overlay=' + overlay, 'main.go', path, replacement], { cwd, encoding: 'utf8', env: { ...process.env, GOPROXY: 'off' } })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  assert.deepEqual(JSON.parse(result.stdout), { initial: '', readOnly: true, firstMode: 0o600, secondMode: 0o600, replaced: true, roundTrip: true })
  assert.equal(statSync(path).mode & 0o777, 0o600, '更新权限过宽的旧文件时也必须恢复 0600')
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { MODEL_KEY: replacement, JEV_API_KEY: 'gateway-value' })
})
