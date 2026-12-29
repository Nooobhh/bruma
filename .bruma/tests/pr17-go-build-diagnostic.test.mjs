import assert from 'node:assert/strict'
import test from 'node:test'
import { reportRows, EvalTestRunError } from '../../mac/executor/ci-snapshot.mjs'

test('PR17 Go build reports preserve every compiler diagnostic for baseline verification', async () => {
  const detail = '# example.org/app/eval_test\neval/value_test.go:9:14: undefined: api.Added\neval/value_test.go:10:17: unknown field Enabled in struct literal of type api.Config\nFAIL example.org/app/eval [build failed]'
  const xml = `<testsuite><testcase classname="backend/eval" name="build"><error type="BuildError" message="build failed">${detail}</error></testcase></testsuite>`
  await assert.rejects(reportRows(xml), error => {
    assert.ok(error instanceof EvalTestRunError)
    assert.equal(error.source.name, 'build')
    assert.equal(error.source.state, 'invalid')
    assert.equal(error.source.message, 'build failed')
    assert.equal(error.diagnostic, detail)
    return true
  })
})
