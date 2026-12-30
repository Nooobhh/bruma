import assert from 'node:assert/strict'
import test from 'node:test'
import { hostname } from 'node:os'
import { publicSummary } from '../../mac/executor/check-log.mjs'

test('失败摘要保留常见框架的中文标题、层级、相对路径和子测试名', () => {
  const cases = [
    ['not ok 1 - 扫描跳过基线落后的 PR，清理旧任务', 'not ok 1 - 扫描跳过基线落后的 PR，清理旧任务'],
    ['FAIL test/mac/failure.spec.ts > group > case', 'FAIL test/mac/failure.spec.ts > group > case'],
    ['FAILED tests/test_foo.py::test_bar - assert 1 == 2', 'FAILED tests/test_foo.py::test_bar - assert 1 == 2'],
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
