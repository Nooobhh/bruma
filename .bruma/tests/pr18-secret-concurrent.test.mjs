import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

test('pr18 两个保存入口并发更新不同账户时不丢失已保存密钥', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr18-concurrent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = fileURLToPath(new URL('../../mac/app/', import.meta.url))
  const mod = readFileSync(join(cwd, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)[1]
  const source = join(dir, 'probe.go')
  const overlay = join(dir, 'overlay.json')
  const path = join(dir, 'secrets.json')
  writeFileSync(source, `package main
import (
  "fmt"
  "os"
  "sync"
  b "${mod}/internal/bruma"
)
func main() {
  path := os.Args[1]
  initial := b.FileSecretStore{Path: path}
  if err := initial.Set("UNCHANGED_KEY", "fixture-preserved"); err != nil { panic(err) }
  accounts := []string{"MODEL_KEY", "JEV_API_KEY"}
  for round := 0; round < 12; round++ {
    start := make(chan struct{})
    failures := make(chan error, len(accounts))
    var wg sync.WaitGroup
    for _, account := range accounts {
      wg.Add(1)
      go func(name string) {
        defer wg.Done()
        store := b.FileSecretStore{Path: path}
        <-start
        failures <- store.Set(name, fmt.Sprintf("fixture-%s-%d", name, round))
      }(account)
    }
    close(start)
    wg.Wait()
    close(failures)
    for err := range failures { if err != nil { panic(err) } }
    for _, name := range accounts {
      got, err := initial.Get(name); if err != nil { panic(err) }
      if got != fmt.Sprintf("fixture-%s-%d", name, round) {
        fmt.Fprintf(os.Stderr, "round %d: update lost for %s", round, name)
        os.Exit(1)
      }
    }
  }
}`)
  writeFileSync(overlay, JSON.stringify({ Replace: { [join(cwd, 'main.go')]: source } }))
  const result = spawnSync('go', ['run', '-overlay=' + overlay, 'main.go', path], { cwd, encoding: 'utf8', env: { ...process.env, GOPROXY: 'off' } })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { UNCHANGED_KEY: 'fixture-preserved', MODEL_KEY: 'fixture-MODEL_KEY-11', JEV_API_KEY: 'fixture-JEV_API_KEY-11' })
  assert.equal(statSync(path).mode & 0o777, 0o600)
})
