import test from 'node:test'
import assert from 'node:assert/strict'
import { matchCases } from '../../mac/executor/ci-snapshot.mjs'
import { junitCases } from '../../mac/executor/junit.ts'

test('pr11 Vitest combines working directory and explicit root', async () => {
  const { reportRows } = await import('../../mac/executor/ci-snapshot.mjs')
  const xml = `<testsuites name="vitest tests"><testsuite name="tests/pr11-price.test.ts"><testcase classname="tests/pr11-price.test.ts" name="calculates price"/></testsuite></testsuites>`
  const selected = { file: 'packages/store/tests/pr11-price.test.ts', name: 'calculates price' }
  for (const command of ['cd packages && vitest run --root store --reporter=junit', 'cd packages && vitest run --root=store --reporter=junit']) {
    const rows = reportRows ? await reportRows(xml, command) : junitCases(xml)
    let result
    assert.doesNotThrow(() => { result = matchCases([selected], rows) }, command)
    assert.equal(result[0].state, 'passed', command)
    for (const file of ['tests/pr11-price.test.ts', 'packages/tests/pr11-price.test.ts', 'store/tests/pr11-price.test.ts']) {
      assert.throws(() => matchCases([{ ...selected, file }], rows), undefined, `${command}: ${file}`)
    }
  }
})
