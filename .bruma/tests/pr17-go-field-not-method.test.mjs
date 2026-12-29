import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from '../../test/mac/ci-fixture.mjs'
import { ciGit } from '../../mac/executor/ci-snapshot.mjs'

test('PR17 a new Go method cannot explain an unknown struct literal field', async t => {
  let goMissingAddition
  await assert.doesNotReject(async () => {
    ({ goMissingAddition } = await import('../../mac/executor/ci-go.mjs'))
  }, 'Go baseline verification must be available')
  assert.equal(typeof goMissingAddition, 'function')
  const f = fixture(t)
  mkdirSync(join(f.project.path, 'api'), { recursive: true })
  f.put('go.mod', 'module example.org/app\n')
  f.put('api/config.go', 'package api\ntype Config struct{}\n')
  const base = f.commit('baseline config')
  f.put('api/config.go', 'package api\ntype Config struct{}\nfunc (c Config) Enabled() bool { return true }\n')
  const tree = { merged: f.commit('add Enabled accessor, not a field'), run: args => ciGit(f.project.path, args) }
  const files = [{ path: 'eval/config_test.go', content: 'package eval_test\nimport "example.org/app/api"\nvar _ = api.Config{Enabled: true}\n' }]
  const source = { name: 'build', message: 'build failed', state: 'invalid', classname: 'eval' }
  const diagnostic = 'eval/config_test.go:3:20: unknown field Enabled in struct literal of type api.Config'
  const actual = await goMissingAddition({ diagnostic, source }, files, new Map([['api/config.go', 'M']]), tree, base)
  assert.equal(actual, false, 'struct literal keys require actual fields, not receiver methods')
})
