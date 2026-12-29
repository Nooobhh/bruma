import { describe, expect, it, vi } from 'vitest'
import { modelJudge } from '../../mac/executor/judge.ts'

const config = { baseUrl: 'https://model.example/v1', apiKey: 'fake-secret', model: 'judge' }
const input = { goal: 'ping', diff: '', description: '', paths: [], dir: 'tests', examples: [], pr: 7 }
const file = 'tests/pr7_ping.spec.ts'
const content = JSON.stringify({
  files: [{ path: file, content: 'test(...)' }],
  cases: [{ file, name: 'ping', kind: 'acceptance', scenario: 'ping', expect: '200', goalRelated: true }], gaps: [],
})
const success = () => Response.json({ choices: [{ message: { content } }] })

describe('modelJudge', () => {
  it.each([
    ['https://model.example/v1', 'https://model.example/v1/chat/completions'],
    ['https://model.example/v1/', 'https://model.example/v1/chat/completions'],
    ['https://model.example', 'https://model.example/v1/chat/completions'],
    ['https://proxy.example/api/v1', 'https://proxy.example/api/v1/chat/completions'],
    ['https://model.example/v1/chat/completions', 'https://model.example/v1/chat/completions'],
    ['https://proxy.example/chat/completions///', 'https://proxy.example/chat/completions'],
  ])('请求地址只补缺少的路径：%s', async (baseUrl, expected) => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(success())
    await modelJudge({ ...config, baseUrl }, send)(input)
    expect(send.mock.calls[0]?.[0]).toBe(expected)
  })

  it.each([408, 429, 500, 502, 503, 504])('HTTP %i 后重试，成功即返回', async status => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status })).mockResolvedValueOnce(success())
    const wait = vi.fn(async (_ms: number) => {})
    await expect(modelJudge(config, send, { wait })(input)).resolves.toBe(content)
    expect(send).toHaveBeenCalledTimes(2)
    expect(wait.mock.calls).toEqual([[2000]])
  })

  it.each([new TypeError('fetch failed'), new DOMException('timeout', 'TimeoutError'), new DOMException('abort', 'AbortError')])(
    '$name 后用新的超时信号重试', async error => {
      const send = vi.fn<typeof fetch>().mockRejectedValueOnce(error).mockResolvedValueOnce(success())
      const wait = vi.fn(async (_ms: number) => {})
      await expect(modelJudge(config, send, { wait })(input)).resolves.toBe(content)
      expect(send.mock.calls[0]?.[1]?.signal).not.toBe(send.mock.calls[1]?.[1]?.signal)
      expect(wait.mock.calls).toEqual([[2000]])
    })

  it('默认只重试两次，保留最后的状态码，不打印响应体', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValue(new Response(config.apiKey, { status: 502 }))
    const wait = vi.fn(async (_ms: number) => {})
    const result = modelJudge(config, send, { wait })(input)
    await expect(result).rejects.toThrow('HTTP 502')
    await expect(result).rejects.not.toThrow(config.apiKey)
    expect(send).toHaveBeenCalledTimes(3)
    expect(wait.mock.calls).toEqual([[2000], [4000]])
  })

  it('按指定次数和间隔重试，网络错误保留原因但不泄露密钥', async () => {
    const send = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('fetch failed: ' + config.apiKey))
    const wait = vi.fn(async (_ms: number) => {})
    const result = modelJudge(config, send, { wait, retries: 1, baseDelayMs: 50 })(input)
    await expect(result).rejects.toThrow('fetch failed')
    await expect(result).rejects.not.toThrow(config.apiKey)
    expect(send).toHaveBeenCalledTimes(2)
    expect(wait.mock.calls).toEqual([[50]])
  })

  it.each([['5', 5000], ['90', 30000], ['-1', 2000], ['invalid', 2000]] as const)(
    'Retry-After 秒数有上限，无效则按默认间隔：%s', async (header, delay) => {
      const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': header } }))
        .mockResolvedValueOnce(success())
      const wait = vi.fn(async (_ms: number) => {})
      await modelJudge(config, send, { wait })(input)
      expect(wait.mock.calls).toEqual([[delay]])
    })

  it.each([400, 401, 403, 404, 422, 501])('HTTP %i 立即报错', async status => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }))
    const wait = vi.fn(async () => {})
    await expect(modelJudge(config, send, { wait })(input)).rejects.toThrow('HTTP ' + status)
    expect(send).toHaveBeenCalledTimes(1)
    expect(wait).not.toHaveBeenCalled()
  })
})
