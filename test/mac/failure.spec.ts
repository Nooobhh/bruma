/** 失败摘要：从完整输出里挑出真正没过的测试和报错，日志噪声不进通知。 */
import { describe, expect, it } from 'vitest'
import { DIGEST_LINES, describeFailure, digest, logPath } from '../../mac/executor/failure.ts'

const INFO_LINE = (n: number) => `{"level":"INFO","msg":"[CacheWarm] ${n}"}`
/**
 * 模拟一次 Go 项目 `boxci run test` 的输出：被测程序打满 INFO 日志，真正的失败（Go 的 `--- FAIL`）夹在中间。
 * `log` 是 boxci 记下的完整日志；`screen` 是它屏幕上的输出：日志最后 40 行（全是 INFO）加结果和日志路径。
 */
function noisyBoxciRun(logFile: string): { log: string; screen: string } {
  const noise = (from: number, count: number) => Array.from({ length: count }, (_, index) => INFO_LINE(from + index))
  const log = [
    '::boxci:: start test 1',
    ...noise(0, 3000),
    '2026/11/20 03:59:46 ERROR cache refresh: upstream rejected key=k2 error="error: code=400"',
    '--- FAIL: TestOrderTotalsRoundDown (0.01s)',
    '    order_total_test.go:85: ',
    INFO_LINE(-1),
    '        \tError Trace:\t/tmp/example/internal/service/order_total_test.go:85',
    '        \tError:      \t"31" is not less than "16"',
    '        \tTest:       \tTestOrderTotalsRoundDown',
    ...noise(3000, 2000),
    'FAIL',
    'FAIL\texample.com/app/internal/service\t220.329s',
    'ok  \texample.com/app/migrations\t0.006s',
    ...noise(5000, 60),
    'FAIL',
    '::boxci:: end test 1 1 382',
  ].join('\n') + '\n'
  const screen = ['上传 app cb688c3e1', '▶ test 1/1: cd backend && go test -tags=unit ./...', '  失败（退出码 1），382 秒',
    '', '—— 日志最后 40 行 ——', ...noise(5020, 40), '', 'app cb688c3e1（v1.4.0）在 worker 上：未通过', '  test 1: 失败（退出码 1）382 秒', `  日志 ${logFile}`].join('\n')
  return { log, screen }
}

describe('失败摘要', () => {
  it('Go 测试：几千行 INFO 日志里挑出 --- FAIL 和它的断言、失败的包、退出原因；夹在中间的日志跳过', () => {
    const { log } = noisyBoxciRun('/tmp/run.log')
    const found = digest(log)
    expect(found.found).toBe(true)
    expect(found.lines).toEqual([
      '--- FAIL: TestOrderTotalsRoundDown (0.01s)',
      '    order_total_test.go:85:',
      '         Error Trace: /tmp/example/internal/service/order_total_test.go:85',
      '         Error:       "31" is not less than "16"',
      '         Test:        TestOrderTotalsRoundDown',
      'FAIL example.com/app/internal/service 220.329s',
      'test 第 1 步失败（退出码 1），382 秒',
    ])
    expect(found.lines.join('\n')).not.toMatch(/CacheWarm|ERROR cache/)
  })

  it('常见的测试框架和编译错误都认得', () => {
    const cases: [string, string][] = [
      ['ok 1 - a\nnot ok 2 - /ping 返回 500\n  ---\n  error: 期望 200\n  ...\nok 3 - b', 'not ok 2 - /ping 返回 500'],
      [' ✓ test/a.spec.ts (3 tests)\n FAIL  test/hub.spec.ts > 待决定 > 到点按默认\nAssertionError: expected 1 to be 2\n Tests  1 failed | 9 passed', 'FAIL  test/hub.spec.ts > 待决定 > 到点按默认'],
      ['tests/test_a.py ..F\nE       assert 1 == 2\nFAILED tests/test_a.py::test_x - assert 1 == 2', 'FAILED tests/test_a.py::test_x - assert 1 == 2'],
      ['running 2 tests\ntest a::b ... ok\ntest a::c ... FAILED\nthread \'a::c\' panicked at src/a.rs:3:5:', 'test a::c ... FAILED'],
      ['# github.com/x/y\ninternal/a.go:12:3: undefined: foo', 'internal/a.go:12:3: undefined: foo'],
      ['src/a.ts(3,7): error TS2322: Type \'string\' is not assignable to type \'number\'.', 'src/a.ts(3,7): error TS2322'],
      ['panic: runtime error: index out of range [3] with length 3\n\ngoroutine 1 [running]:', 'panic: runtime error'],
    ]
    for (const [output, wanted] of cases) {
      const found = digest(output)
      expect(found.found, output).toBe(true)
      expect(found.lines.join('\n'), output).toContain(wanted)
    }
  })

  it('认不出时如实说，给去掉日志噪声后的最后几行，不当成找到了', () => {
    const output = [...Array.from({ length: 50 }, (_, index) => `{"level":"INFO","msg":"tick ${index}"}`), '✓ built in 28.58s', '构建产物比预期大', '::boxci:: end build 1 2 30'].join('\n')
    const found = digest(output)
    expect(found.found).toBe(false)
    expect(found.lines).toEqual(['✓ built in 28.58s', '构建产物比预期大', 'build 第 1 步失败（退出码 2），30 秒'])
    const text = describeFailure(output, undefined, '/tmp/x/run.log')
    expect(text).toContain('没认出是哪个测试没过')
    expect(text).toContain('完整日志：`/tmp/x/run.log`')
  })

  it('ERROR 级别的日志不是噪声：认不出具体失败时优先留着报错，INFO 照样去掉', () => {
    const output = ['2026-11-20T08:00:00Z INFO deploy start', '2026-11-20T08:00:01Z ERROR deploy failed: healthcheck connection refused',
      '{"level":"error","msg":"push rejected"}', 'time=x level=error msg="disk full"', ...Array.from({ length: 30 }, (_, index) => `2026-11-20T08:00:02Z INFO cleanup ${index}`)].join('\n')
    const found = digest(output)
    expect(found.found).toBe(false)
    expect(found.lines).toEqual(['2026-11-20T08:00:01Z ERROR deploy failed: healthcheck connection refused', '{"level":"error","msg":"push rejected"}', 'time=x level=error msg="disk full"'])
  })

  it('时间戳带时区偏移的日志一样分得清：ERROR 在前、几十行 INFO 在后，ERROR 留着，INFO 一条不留', () => {
    for (const zone of ['Z', '+08:00', '-08:00', '+0800', '']) {
      const output = [`2026-11-20T08:00:01${zone} ERROR deploy failed: healthcheck connection refused`,
        ...Array.from({ length: 30 }, (_, index) => `2026-11-20T08:00:02.123${zone} INFO cleanup ${index}`)].join('\n')
      const found = digest(output)
      expect(found.lines, zone).toEqual([`2026-11-20T08:00:01${zone} ERROR deploy failed: healthcheck connection refused`])
    }
    expect(digest('2026-11-20 08:00:01,456 +0800 [ERROR] 写入失败\n2026-11-20 08:00:02,001 +0800 [INFO] 收尾').lines).toEqual(['2026-11-20 08:00:01,456 +0800 [ERROR] 写入失败'])
  })

  it('认不出时也守长度上限：行数、每行、总字数都算上退出原因；放不下先丢普通行，留报错', () => {
    const plain = Array.from({ length: 8 }, (_, index) => `step ${index} ${'y'.repeat(300)}`)
    const errors = Array.from({ length: 6 }, (_, index) => `2026-11-20T08:00:01Z ERROR 第 ${index} 个 ${'z'.repeat(300)}`)
    for (const output of [plain.join('\n'), `${plain.join('\n')}\n::boxci:: end publish 1 1 9`, [...errors, ...plain, '::boxci:: end publish 1 1 9'].join('\n')]) {
      const found = digest(output)
      expect(found.found).toBe(false)
      expect(found.lines.length).toBeLessThanOrEqual(DIGEST_LINES)
      expect(found.lines.join('\n').length, output.slice(-40)).toBeLessThanOrEqual(1500)
      expect(found.lines.every(line => [...line].length <= 201)).toBe(true)
      if (output.includes('::boxci::')) expect(found.lines.at(-1)).toBe('publish 第 1 步失败（退出码 1），9 秒')
    }
    const mixed = digest([...errors, ...plain].join('\n'))
    expect(mixed.lines.filter(line => line.includes(' ERROR ')).length).toBeGreaterThan(mixed.lines.filter(line => line.startsWith('step')).length)
  })

  it('摘要有长度上限：失败很多时只列放得下的整块，说还有几处没列；超长的行截断', () => {
    const output = Array.from({ length: 40 }, (_, index) => `--- FAIL: TestCase${index} (0.00s)\n    a_test.go:${index}: ${'x'.repeat(500)}`).join('\n')
    const found = digest(output)
    expect(found.lines.length).toBeLessThanOrEqual(DIGEST_LINES)
    expect(found.lines.join('\n').length).toBeLessThanOrEqual(1500)
    expect(found.lines.every(line => [...line].length <= 201)).toBe(true)
    expect(found.more).toBe(40 - found.lines.length / 2)
    expect(describeFailure(output)).toContain(`还有 ${found.more} 处失败没列出`)
  })

  it('同一个失败重复出现只列一次；输出里的 ``` 不会把代码块弄断', () => {
    expect(digest('--- FAIL: TestA (0.01s)\n--- FAIL: TestA (0.02s)').lines).toEqual(['--- FAIL: TestA (0.01s)'])
    const text = describeFailure('Error: 坏了 ```js\nfatal: ``` 在这')
    expect(text.match(/```/g)).toHaveLength(2)
  })

  it('从 boxci 的屏幕输出里读出完整日志在哪', () => {
    expect(logPath(noisyBoxciRun('/Users/x/.cache/boxci/app/abc/run.log').screen)).toBe('/Users/x/.cache/boxci/app/abc/run.log')
    expect(logPath('没有日志行')).toBeUndefined()
  })
})
