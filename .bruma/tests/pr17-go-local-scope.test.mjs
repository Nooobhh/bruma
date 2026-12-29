import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from '../../test/mac/ci-fixture.mjs'
import { ciGit } from '../../mac/executor/ci-snapshot.mjs'

test('PR17 function-local Go variables do not establish newly exported package symbols', async t => {
  let goMissingAddition
  await assert.doesNotReject(async () => {
    ({ goMissingAddition } = await import('../../mac/executor/ci-go.mjs'))
  }, 'Go baseline verification must be available')
  assert.equal(typeof goMissingAddition, 'function')
  const f = fixture(t)
  mkdirSync(join(f.project.path, 'api'), { recursive: true })
  f.put('go.mod', 'module example.org/app\n')
  f.put('api/value.go', 'package api\nfunc Value() int { return 1 }\n')
  const base = f.commit('baseline value helper')
  f.put('api/value.go', 'package api\nfunc Value() int {\n var InternalValue = 2\n return InternalValue\n}\n')
  const tree = { merged: f.commit('refactor implementation using local variable'), run: args => ciGit(f.project.path, args) }
  const files = [{ path: 'eval/value_test.go', content: 'package eval_test\nimport "example.org/app/api"\nvar _ = api.InternalValue\n' }]
  const source = { name: 'build', message: 'build failed', state: 'invalid', classname: 'eval' }
  const diagnostic = 'eval/value_test.go:3:13: undefined: api.InternalValue'
  const actual = await goMissingAddition({ diagnostic, source }, files, new Map([['api/value.go', 'M']]), tree, base)
  assert.equal(actual, false, 'a local variable cannot resolve api.InternalValue for an importing package')
})
