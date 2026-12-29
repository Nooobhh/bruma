import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from '../../test/mac/ci-fixture.mjs'
import { ciGit } from '../../mac/executor/ci-snapshot.mjs'

test('PR17 every Go compiler error must independently identify a newly added declaration', async t => {
  let goMissingAddition
  await assert.doesNotReject(async () => {
    ({ goMissingAddition } = await import('../../mac/executor/ci-go.mjs'))
  }, 'Go baseline verification must be available')
  assert.equal(typeof goMissingAddition, 'function')
  const f = fixture(t)
  mkdirSync(join(f.project.path, 'api'), { recursive: true })
  f.put('go.mod', 'module example.org/app\n')
  f.put('api/old.go', 'package api\nfunc Existing() {}\n')
  f.put('api/main.go', 'package api\ntype Config struct{}\ntype Other struct{}\n')
  const base = f.commit('existing declarations')
  f.g('rm', '-q', 'api/old.go')
  f.put('api/main.go', 'package api\ntype Config struct{ Enabled bool }\ntype Other struct{}\nfunc (c *Config) Run() {}\nfunc Existing() {}\nfunc Added() {}\n// func CommentOnly() {}\nconst Example = `func StringOnly() {}`\n')
  const tree = { merged: f.commit('move existing declarations and add a new API'), run: args => ciGit(f.project.path, args) }
  const changed = new Map([['api/old.go', 'D'], ['api/main.go', 'M']])
  const files = [{ path: 'eval/value_test.go', content: 'package eval_test\nimport "example.org/app/api"\nfunc check() { api.Added() }\n' }]
  const source = { name: 'build', state: 'invalid', message: 'build failed', classname: 'eval' }
  const run = (diagnostic, selected = files, row = source) => goMissingAddition({ diagnostic, source: row }, selected, changed, tree, base)
  const at = 'eval/value_test.go:3:16: '
  const valid = at + 'undefined: api.Added'
  assert.equal(await run(valid), true)
  for (const reason of ['undefined: api.Existing', 'undefined: api.CommentOnly', 'undefined: api.StringOnly', 'undefined: other.Added', 'undefined: api.Typo', 'unknown field Enabled in struct literal of type api.Other', 'x.Run undefined (type *api.Other has no field or method Run)', 'syntax error: unexpected name', 'cannot use 1 as string value']) {
    assert.equal(await run(valid + '\n' + at + reason), false, reason)
  }
  assert.equal(await run(valid + '\napi/main.go:4:2: undefined: api.Added'), false)
  assert.equal(await run(valid + '\npanic: unrelated runtime failure'), false)
  assert.equal(await run('# example.org/app/eval\nFAIL example.org/app/eval [build failed]'), false)
  assert.equal(await run(valid, files, { ...source, name: 'TestValue' }), false)
  assert.equal(await run(valid, files, { ...source, state: 'failed' }), false)
  assert.equal(await run(valid, [...files, { ...files[0], path: 'other/eval/value_test.go' }]), false)
})
