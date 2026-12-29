import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

test('pr18 登记目录每次重新读取并按指定 HOME 展开和回退', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-pr18-picker-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cwd = fileURLToPath(new URL('../../mac/app/', import.meta.url))
  const mod = readFileSync(join(cwd, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)[1]
  const source = join(dir, 'probe.go')
  const overlay = join(dir, 'overlay.json')
  const home = join(dir, 'fixture-home')
  const absolute = join(dir, 'external projects')
  const nested = join(home, '开发', 'repo group')
  const relative = join(home, 'work', 'repos')
  const regularFile = join(home, 'not-a-directory')
  const settings = join(dir, 'executor.json')
  for (const path of [absolute, nested, relative, join(home, 'Project')]) mkdirSync(path, { recursive: true })
  writeFileSync(regularFile, 'fixture')
  const cases = [
    [absolute, absolute],
    ['~/开发/repo group', nested],
    ['work/repos', relative],
    ['  work/./repos/  ', relative],
    ['~', home],
    ['~/', home],
    ['~/missing-repository', home],
    [join(dir, 'missing-absolute-directory'), home],
    [regularFile, home],
    ['~/开发/repo group', nested],
  ]
  writeFileSync(source, `package main
import (
  "encoding/json"
  "os"
  b "${mod}/internal/bruma"
)
func main() {
  var roots []string
  if err := json.NewDecoder(os.Stdin).Decode(&roots); err != nil { panic(err) }
  results := []string{}
  for _, root := range roots {
    raw, err := json.Marshal(map[string]string{"projectsRoot": root}); if err != nil { panic(err) }
    if err := os.WriteFile(os.Args[1], raw, 0600); err != nil { panic(err) }
    results = append(results, b.PickerDirectory(os.Args[1], os.Args[2]))
  }
  json.NewEncoder(os.Stdout).Encode(results)
}`)
  writeFileSync(overlay, JSON.stringify({ Replace: { [join(cwd, 'main.go')]: source } }))
  const result = spawnSync('go', ['run', '-overlay=' + overlay, 'main.go', settings, home], { cwd, encoding: 'utf8', input: JSON.stringify(cases.map(([root]) => root)), env: { ...process.env, GOPROXY: 'off' } })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
  const results = JSON.parse(result.stdout)
  assert.equal(results.length, cases.length)
  for (const [i, [root, expected]] of cases.entries()) {
    assert.equal(results[i], expected, `第 ${i + 1} 次打开目录选择器，projectsRoot=${JSON.stringify(root)}`)
  }
})
