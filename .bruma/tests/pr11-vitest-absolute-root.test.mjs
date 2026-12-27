import test from 'node:test'
import assert from 'node:assert/strict'
import { matchCases } from '../../mac/executor/ci-snapshot.mjs'
import { junitCases } from '../../mac/executor/junit.ts'

test('pr11 absolute Vitest classname from sibling runner root cannot satisfy selected case', async () => {
  const { reportRows } = await import('../../mac/executor/ci-snapshot.mjs')
  const xml = `<testsuites name="vitest tests"><testsuite name="tests/pr11-user.test.ts"><testcase classname="/workspace/repo/admin/tests/pr11-user.test.ts" name="loads user"/></testsuite></testsuites>`
  const rows = reportRows ? await reportRows(xml, 'cd web && vitest run --reporter=junit') : junitCases(xml)
  const unrelated = { file: 'tests/pr11-user.test.ts', name: 'loads user' }
  assert.throws(() => matchCases([unrelated], rows), undefined, 'An absolute sibling path must not match solely by its trailing filename and directory')
})
