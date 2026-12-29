import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from '../../test/mac/ci-fixture.mjs'
import { ciGit } from '../../mac/executor/ci-snapshot.mjs'

test('PR17 baseline accepts added Go functions fields and pointer methods in an aliased nested module', async t => {
  let goMissingAddition
  await assert.doesNotReject(async () => {
    ({ goMissingAddition } = await import('../../mac/executor/ci-go.mjs'))
  }, 'Go baseline verification must be available')
  assert.equal(typeof goMissingAddition, 'function')
  const f = fixture(t)
  mkdirSync(join(f.project.path, 'backend/api'), { recursive: true })
  f.put('go.mod', 'module example.org/outer\n')
  f.put('backend/go.mod', 'module example.org/service\n')
  f.put('backend/api/config.go', 'package api\ntype Config struct { Name string }\n')
  const base = f.commit('baseline nested Go module')
  f.put('backend/api/config.go', 'package api\ntype Config struct {\n Name string\n Enabled bool\n}\nfunc (c *Config) Start() error { return nil }\nfunc NewConfig() *Config { return &Config{} }\n')
  const tree = { merged: f.commit('implement configuration API'), run: args => ciGit(f.project.path, args) }
  const changed = new Map([['backend/api/config.go', 'M']])
  const files = [{ path: 'backend/eval/config_test.go', content: 'package eval_test\nimport (\n svc "example.org/service/api"\n "testing"\n)\nfunc TestConfig(t *testing.T) {\n c := svc.NewConfig()\n _ = svc.Config{Enabled: true}\n _ = c.Start()\n}\n' }]
  const source = { name: 'build', state: 'invalid', message: 'build failed', classname: 'backend/eval' }
  const diagnostics = ['eval/config_test.go:7:11: undefined: svc.NewConfig', 'eval/config_test.go:8:17: unknown field Enabled in struct literal of type svc.Config', 'eval/config_test.go:9:8: c.Start undefined (type *svc.Config has no field or method Start)']
  for (const lines of [...diagnostics.map(line => [line]), diagnostics]) {
    const diagnostic = ['# example.org/service/eval_test', ...lines, 'FAIL example.org/service/eval [build failed]'].join('\n')
    assert.equal(await goMissingAddition({ diagnostic, source }, files, changed, tree, base), true, diagnostic)
  }
})
