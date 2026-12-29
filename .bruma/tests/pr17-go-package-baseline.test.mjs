import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from '../../test/mac/ci-fixture.mjs'
import { ciGit } from '../../mac/executor/ci-snapshot.mjs'

test('PR17 missing Go packages must be newly introduced production packages in the local module', async t => {
  let goMissingAddition
  await assert.doesNotReject(async () => {
    ({ goMissingAddition } = await import('../../mac/executor/ci-go.mjs'))
  }, 'Go baseline verification must be available')
  assert.equal(typeof goMissingAddition, 'function')
  const f = fixture(t)
  for (const dir of ['oldapi', 'freshapi', 'testonly']) mkdirSync(join(f.project.path, dir), { recursive: true })
  f.put('go.mod', 'module example.org/service\n')
  f.put('oldapi/old.go', 'package oldapi\nconst Existing = 1\n')
  const base = f.commit('existing local package')
  f.put('oldapi/new.go', 'package oldapi\nconst Added = 2\n')
  f.put('freshapi/new.go', 'package freshapi\nconst Value = 3\n')
  f.put('testonly/helper_test.go', 'package testonly\nconst Value = 4\n')
  const tree = { merged: f.commit('add local packages and tests'), run: args => ciGit(f.project.path, args) }
  const changed = new Map([['oldapi/new.go', 'A'], ['freshapi/new.go', 'A'], ['testonly/helper_test.go', 'A']])
  const source = { name: 'build', state: 'invalid', message: 'build failed', classname: 'eval' }
  const check = async (target, message, imported = target) => {
    const files = [{ path: 'eval/package_test.go', content: `package eval_test\nimport _ "${imported}"\n` }]
    const diagnostic = `eval/package_test.go:2:8: ${message}`
    return goMissingAddition({ diagnostic, source }, files, changed, tree, base)
  }
  const fresh = 'example.org/service/freshapi'
  const regular = target => `no required module provides package ${target}; to add it:\n\tgo get ${target}`
  assert.equal(await check(fresh, regular(fresh), fresh), false, 'blank imports are not used as symbol evidence')
  const evaluate = async (target, message, imported = target) => {
    const files = [{ path: 'eval/package_test.go', content: `package eval_test\nimport api "${imported}"\nvar _ = api.Value\n` }]
    return goMissingAddition({ diagnostic: `eval/package_test.go:2:8: ${message}`, source }, files, changed, tree, base)
  }
  assert.equal(await evaluate(fresh, regular(fresh)), true)
  assert.equal(await evaluate(fresh, `cannot find package "${fresh}" in any of:\n\t/go/src/${fresh} (from $GOROOT)\n\t/work/src/${fresh} (from $GOPATH)`), true)
  for (const target of ['example.org/service/oldapi', 'example.org/service/testonly', 'example.org/service/missing', 'example.org/service-extra/freshapi', 'other.org/service/freshapi']) {
    assert.equal(await evaluate(target, regular(target)), false, target)
  }
  assert.equal(await evaluate(fresh, regular(fresh), 'example.org/service/oldapi'), false)
})
