import assert from 'node:assert/strict'
import test from 'node:test'
import { hostname } from 'node:os'
import { publicSummary } from '../../mac/executor/check-log.mjs'
import { evidenceIO } from '../../mac/executor/ci-evidence.mjs'

test('失败摘要保留常见框架的中文标题、层级、相对路径和子测试名', () => {
  const cases = [
    ['not ok 1 - 扫描跳过基线落后的 PR，清理旧任务', 'not ok 1 - 扫描跳过基线落后的 PR，清理旧任务'],
    ['FAIL test/mac/failure.spec.ts > group > case', 'FAIL test/mac/failure.spec.ts > group > case'],
    ['FAILED tests/test_foo.py::test_bar - assert 1 == 2', 'FAILED tests/test_foo.py::test_bar'],
    ['--- FAIL: TestFoo/sub_case (0.01s)', '--- FAIL: TestFoo/sub_case'],
    ['test a::b ... FAILED', 'test a::b ... FAILED'],
  ]
  for (const [output, expected] of cases) assert.ok(publicSummary(output).includes(expected), output)
})

test('失败摘要过滤绝对路径、凭据和主机名，但保留安全测试名', () => {
  const output = [
    'not ok 1 - /Users/xxx/private test',
    'not ok 2 - /home/xxx/private test',
    'not ok 3 - /private/var/private test',
    'not ok 4 - C:\\Users\\xxx\\private test',
    'not ok 5 - token=secret-value',
    'not ok 6 - https://user:password@example.invalid/test',
    `not ok 7 - ${hostname()} network failure`,
    'not ok 8 - safe 中文标题 /api/v1 > case',
  ].join('\n')
  const summary = publicSummary(output)
  assert.deepEqual(summary, ['not ok 8 - safe 中文标题 /api/v1 > case'])
})

test('pytest 摘要保留测试标识但不发布断言操作数', () => {
  const summary = publicSummary("FAILED tests/test_profile.py::test_display_name - AssertionError: assert 'private-customer@example.invalid' == 'anonymous'")
  assert.deepEqual(summary, ['FAILED tests/test_profile.py::test_display_name'])
  assert.doesNotMatch(summary.join('\\n'), /private-customer@example\\.invalid/)
})

test('失败评论只含一次复现命令且限长时保留阶段退出码', async () => {
  const comments = []
  const task = { number: 28, head: 'a'.repeat(40), base: 'b'.repeat(40), revision: 'c'.repeat(64) }
  const io = evidenceIO({ task, evidence: { statuses: new Map() }, write: async action => action(), remote: {
    async *comments() {}, async comment(body) { comments.push(body) },
  } })
  const command = 'boxci run lint test'
  await io.checkFailure({ task, check: ['lint', 'test'], reason: `测试失败，复现：${command}`,
    summary: [...Array.from({ length: 15 }, (_, i) => `not ok ${i + 1} - checkout case ${i + 1}`), 'test 第 3 步失败（退出码 7）'],
    log: '<executor.json 所在目录>/check-logs/attempt.run.log' })
  assert.equal(comments.length, 1)
  const [body] = comments
  assert.equal(body.split(command).length - 1, 1)
  assert.match(body, /test 第 3 步失败（退出码 7）/)
  assert.ok(body.includes('check-logs/attempt.run.log'))
})
