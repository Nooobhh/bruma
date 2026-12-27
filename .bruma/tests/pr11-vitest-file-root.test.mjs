import test from 'node:test'
import assert from 'node:assert/strict'
import { matchCases } from '../../mac/executor/ci-snapshot.mjs'
import { junitCases } from '../../mac/executor/junit.ts'

test('pr11 explicit relative JUnit file respects the Vitest working directory', async () => {
  const { reportRows } = await import('../../mac/executor/ci-snapshot.mjs')
  const xml = `<testsuites name="vitest tests"><testsuite name="tests/pr11-profile.test.js"><testcase file="tests/pr11-profile.test.js" classname="tests/pr11-profile.test.js" name="updates profile"/></testsuite></testsuites>`
  const rows = reportRows ? await reportRows(xml, 'cd frontend && vitest run --reporter=junit') : junitCases(xml)
  const wrong = { file: 'tests/pr11-profile.test.js', name: 'updates profile' }
  assert.throws(() => matchCases([wrong], rows), undefined, 'The repository-root file is not the file executed from frontend')
  const right = { ...wrong, file: 'frontend/tests/pr11-profile.test.js' }
  let result
  assert.doesNotThrow(() => { result = matchCases([right], rows) }, 'The explicit relative file must resolve within frontend')
  assert.equal(result[0].state, 'passed')
})
