import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

test('pr18 损坏的密钥文件拒绝读取和覆盖且错误不回显内容', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr18-corrupt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = fileURLToPath(new URL('../../mac/app/', import.meta.url))
  const mod = readFileSync(join(cwd, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)[1]
  const source = join(dir, 'probe.go')
  const overlay = join(dir, 'overlay.json')
  const path = join(dir, 'secrets.json')
  const marker = 'PR18_PRIVATE_FIXTURE_8721'
  const samples = ['', 'null', JSON.stringify(marker), JSON.stringify([marker]), '{"MODEL_KEY":"' + marker + '"', '{"MODEL_KEY":"' + marker + '"} trailing', JSON.stringify({ MODEL_KEY: marker, OTHER: false }), JSON.stringify({ MODEL_KEY: marker, OTHER: null }), JSON.stringify({ MODEL_KEY: marker, OTHER: { nested: marker } })]
  writeFileSync(source, `package main
import (
  "bytes"
  "encoding/json"
  "fmt"
  "os"
  b "${mod}/internal/bruma"
)
func main() {
  store := b.FileSecretStore{Path: os.Args[1]}
  var samples []string
  if err := json.NewDecoder(os.Stdin).Decode(&samples); err != nil { panic(err) }
  rows := []map[string]any{}
  for _, sample := range samples {
    if err := os.WriteFile(store.Path, []byte(sample), 0600); err != nil { panic(err) }
    value, readErr := store.Get("MODEL_KEY")
    writeErr := store.Set("MODEL_KEY", "PR18_NEW_PRIVATE_FIXTURE")
    after, err := os.ReadFile(store.Path); if err != nil { panic(err) }
    rows = append(rows, map[string]any{
      "readFailed": readErr != nil, "writeFailed": writeErr != nil,
      "empty": value == "", "unchanged": bytes.Equal(after, []byte(sample)),
      "readError": fmt.Sprint(readErr), "writeError": fmt.Sprint(writeErr),
    })
  }
  json.NewEncoder(os.Stdout).Encode(rows)
}`)
  writeFileSync(overlay, JSON.stringify({ Replace: { [join(cwd, 'main.go')]: source } }))
  const result = spawnSync('go', ['run', '-overlay=' + overlay, 'main.go', path], { cwd, encoding: 'utf8', input: JSON.stringify(samples), env: { ...process.env, GOPROXY: 'off' } })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  assert.equal(result.stdout.includes(marker) || result.stderr.includes(marker), false, '错误不能包含原文件中的密钥')
  assert.equal(result.stdout.includes('PR18_NEW_PRIVATE_FIXTURE'), false, '错误不能包含拟写入的密钥')
  const rows = JSON.parse(result.stdout)
  assert.equal(rows.length, samples.length)
  for (const [i, row] of rows.entries()) {
    assert.equal(row.readFailed, true, `损坏样本 ${i} 应拒绝读取`)
    assert.equal(row.writeFailed, true, `损坏样本 ${i} 应拒绝写入`)
    assert.equal(row.empty, true, `损坏样本 ${i} 不能返回部分密钥`)
    assert.equal(row.unchanged, true, `损坏样本 ${i} 必须原样保留`)
    for (const message of [row.readError, row.writeError]) {
      assert.match(message, /secrets\.json/, `样本 ${i} 应指出需要修复的文件`)
      assert.match(message, /格式|JSON|format/i, `样本 ${i} 应报告格式问题`)
    }
  }
})
