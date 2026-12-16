/** 大模型判断器，以及“Jev 初筛、大模型判断”的研判：用假的网络请求和假的判断器，不联网。 */
import { describe, expect, it } from 'vitest'
import { Hub } from '../../server/hub/hub.ts'
import type { Judge, Judgement } from '../../server/hub/assessor.ts'
import { RETRY_WAIT_MS, llmJudge, parseRuling, type LlmConfig, type LlmJudge, type Ruling } from '../../server/hub/llm.ts'
import type { Project } from '../../server/hub/projects.ts'

const config: LlmConfig = { baseUrl: 'https://router.example', apiKey: 'test-key', model: 'some-model' }
const projects: Project[] = [
  { name: 'acme', description: 'API 网关', host: 'mac', path: '/p/acme' },
  { name: 'fork-api', description: 'ForkAPI 分叉', host: 'mac', path: '/p/fork-api' },
]
function fake(content: string, status = 200) {
  const calls: { url: string; init: RequestInit }[] = []
  const send = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(status === 200 ? JSON.stringify({ choices: [{ message: { content } }] }) : 'busy', { status })
  }) as typeof fetch
  return { send, calls }
}
const said = (ruling: Record<string, unknown>) => JSON.stringify({ work: true, project: 'acme', mode: 'oneshot', sure: true, title: '升级依赖', reason: '目标明确', ...ruling })

describe('大模型判断器', () => {
  it('项目登记表放在系统提示里，原话单独放在用户消息里当资料', async () => {
    const { send, calls } = fake(said({}))
    await llmJudge(config, send)({ text: '把 acme 的依赖升一下', projects })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://router.example/v1/chat/completions')
    expect(calls[0]!.init.headers).toMatchObject({ Authorization: 'Bearer test-key' })
    const body = JSON.parse(String(calls[0]!.init.body))
    expect(body.model).toBe('some-model')
    const [system, user] = body.messages
    expect(system.role).toBe('system')
    expect(system.content).toContain('- acme：API 网关')
    expect(system.content).not.toContain('把 acme 的依赖升一下')
    expect(user).toEqual({ role: 'user', content: '来源：Alma 主对话\n<消息>\n把 acme 的依赖升一下\n</消息>' })
  })
  it('读出结论：执行方式换成工单的说法，包在代码块里也认', async () => {
    const { send } = fake('```json\n' + said({ mode: 'interactive' }) + '\n```')
    expect(await llmJudge(config, send)({ text: 't', projects })).toEqual({ work: true, project: 'acme', mode: 'herdr', sure: true, title: '升级依赖', reason: '目标明确', model: 'some-model' })
  })
  it('不属于任何项目写 null；不是活时不给执行方式，按持续对话算', () => {
    expect(parseRuling(said({ project: null }), projects)).toMatchObject({ project: null, sure: true })
    expect(parseRuling(said({ project: 'null' }), projects).project).toBeNull()
    expect(parseRuling(said({ work: false, project: null, mode: null }), projects)).toMatchObject({ work: false, mode: 'herdr', sure: true })
  })
  it('选了登记表以外的项目：当作没把握，不猜', () => {
    expect(parseRuling(said({ project: 'nowhere' }), projects)).toMatchObject({ project: 'nowhere', sure: false })
  })
  it('回答读不懂或格式不对：报错，不猜', async () => {
    expect(() => parseRuling('我觉得应该接', projects)).toThrow('没有交回可读的 JSON')
    expect(() => parseRuling(said({ sure: 'yes' }), projects)).toThrow('work 和 sure')
    expect(() => parseRuling(said({ project: 3 }), projects)).toThrow('project 要是项目名或 null')
    expect(() => parseRuling(said({ mode: 'weekly' }), projects)).toThrow('没见过的执行方式')
    await expect(llmJudge(config, fake('', 503).send, async () => {})({ text: 't', projects })).rejects.toThrow('HTTP 503')
  })
})

describe('主模型不行时：重试和备用模型', () => {
  /** 按模型排好每一次的回应：数字是 HTTP 状态，'timeout' 是超时，'offline' 是连不上，'garbled' 是读不懂的回答，'ok' 是正常结论。 */
  function scripted(plan: Record<string, string[]>) {
    const asked: string[] = [], waited: number[] = []
    const send = (async (_url: string, init: RequestInit) => {
      const model = JSON.parse(String(init.body)).model as string
      asked.push(model)
      const next = plan[model]!.shift()!
      if (next === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      if (next === 'offline') throw new TypeError('fetch failed')
      if (/^\d+$/.test(next)) return new Response('busy', { status: Number(next) })
      return Response.json({ choices: [{ message: { content: next === 'garbled' ? '{"work":false,"title":"x","}' : said({}) } }] })
    }) as typeof fetch
    const judge = llmJudge({ ...config, model: 'main', fallback: 'spare' }, send, async ms => { waited.push(ms) })
    return { asked, waited, judge: () => judge({ text: 't', projects }) }
  }

  it('主模型限流、没线路、连不上、超时、读不懂：立刻换备用的，不等；结论里记着是备用模型判的', async () => {
    for (const trouble of ['429', '503', 'offline', 'timeout', 'garbled']) {
      const { asked, waited, judge } = scripted({ main: [trouble], spare: ['ok'] })
      expect((await judge()).model).toBe('spare')
      expect(asked).toEqual(['main', 'spare'])
      expect(waited).toEqual([])
    }
  })

  it('两个都一时忙：等一下再各问一次，主模型先问', async () => {
    const both = scripted({ main: ['429', 'ok'], spare: ['502'] })
    expect((await both.judge()).model).toBe('main')
    expect(both.asked).toEqual(['main', 'spare', 'main'])
    expect(both.waited).toEqual([RETRY_WAIT_MS])
    const later = scripted({ main: ['503', '503'], spare: ['offline', 'ok'] })
    expect((await later.judge()).model).toBe('spare')
    expect(later.asked).toEqual(['main', 'spare', 'main', 'spare'])
  })

  it('超时、读不懂的不再问同一个模型：第二轮只问一时忙的那个，都不是忙就不等', async () => {
    const one = scripted({ main: ['timeout'], spare: ['429', 'ok'] })
    expect((await one.judge()).model).toBe('spare')
    expect(one.asked).toEqual(['main', 'spare', 'spare'])
    const none = scripted({ main: ['garbled'], spare: ['timeout'] })
    await expect(none.judge()).rejects.toThrow()
    expect(none.asked).toEqual(['main', 'spare'])
    expect(none.waited).toEqual([])
  })

  it('都不行：报错，每一次的原因都在，最后一次的放最前面', async () => {
    const { judge } = scripted({ main: ['429', '503'], spare: ['429', 'timeout'] })
    await expect(judge()).rejects.toThrow(/^大模型（spare）The operation was aborted due to timeout；大模型（main）返回 HTTP 503：busy；大模型（spare）返回 HTTP 429：busy；大模型（main）返回 HTTP 429：busy$/)
  })

  it('没配备用模型、或备用的就是主模型：只问这一个，忙的话等一下再问一次', async () => {
    for (const fallback of [undefined, 'main']) {
      const asked: string[] = []
      const send = (async (_url: string, init: RequestInit) => { asked.push(JSON.parse(String(init.body)).model); return new Response('busy', { status: 429 }) }) as typeof fetch
      await expect(llmJudge({ ...config, model: 'main', ...(fallback ? { fallback } : {}) }, send, async () => {})({ text: 't', projects })).rejects.toThrow('HTTP 429')
      expect(asked).toEqual(['main', 'main'])
    }
  })
})

const me = { source: 'alma', id: 'me' }
const work: Judgement = { work: { value: true, p: 0.97 }, project: { value: 'acme', p: 0.93 }, mode: { value: 'headless', p: 0.95 } }
const ruling: Ruling = { work: true, project: 'fork-api', mode: 'herdr', sure: true, title: '导出支持 CSV', reason: '明确要求开发新功能' }

/** 交一条消息、判一次：`jev` 和 `llm` 给错误就让它们出错。 */
async function assessed(jev: Partial<Judgement> | Error, llm: Partial<Ruling> | Error, extra: { title?: string } = {}) {
  let asked = 0
  const judge: Judge = async () => { if (jev instanceof Error) throw jev; return { ...work, ...jev } }
  const decide: LlmJudge = async () => { asked++; if (llm instanceof Error) throw llm; return { ...ruling, ...llm } }
  const hub = new Hub({ owner: me, projects, judge, llm: decide })
  hub.request({ id: 'm1', conversation: 'main', at: '2026-11-17T03:00:00Z', text: '给 fork-api 的导出加 CSV', ...extra })
  await hub.tick()
  const [decision] = hub.repo.decisions.byThread('alma:m1')
  return { hub, decision: decision!, asked: () => asked, ticket: decision?.ticketId ? hub.repo.tickets.get(decision.ticketId) : undefined }
}

describe('研判：Jev 初筛，大模型判断', () => {
  it('Jev 有把握不是要做的事（0.95 及以上）：直接不接，不问大模型，不打扰你', async () => {
    const { hub, decision, asked } = await assessed({ work: { value: false, p: 0.95 } }, {})
    expect(decision).toMatchObject({ kind: 'ignore', reason: [{ code: 'notWork' }], audit: { jev: { work: { value: false, p: 0.95 } } } })
    expect(asked()).toBe(0)
    expect(hub.outbox.pending()).toEqual([])
  })
  it('Jev 说不是、但把握不够：照样交给大模型，由它定', async () => {
    const { ticket, asked } = await assessed({ work: { value: false, p: 0.94 } }, {})
    expect(asked()).toBe(1)
    expect(ticket).toMatchObject({ project: 'fork-api', mode: 'herdr', title: '导出支持 CSV' })
  })
  it('大模型有把握要做：接单，项目、方式、标题都照它说的，两边的答案都进审计栏', async () => {
    const { hub, decision, ticket } = await assessed({}, {})
    expect(ticket).toMatchObject({ project: 'fork-api', mode: 'herdr', title: '导出支持 CSV' })
    expect(decision.audit).toMatchObject({ jev: work, llm: ruling })
    expect(hub.outbox.pending()).toEqual([expect.objectContaining({ text: '已接单：导出支持 CSV' })])
  })
  it('Alma 附了标题就用它的；大模型起的标题太长要截断', async () => {
    expect((await assessed({}, {}, { title: 'CSV' })).ticket?.title).toBe('CSV')
    expect((await assessed({}, { title: '一'.repeat(50) })).ticket?.title).toBe(`${'一'.repeat(40)}…`)
  })
  it('Jev 说是活，大模型有把握说不是：听大模型的，不接也不打扰你', async () => {
    const { hub, decision } = await assessed({}, { work: false })
    expect(decision).toMatchObject({ kind: 'ignore', reason: [{ code: 'notWork' }] })
    expect(hub.repo.tickets.list()).toEqual([])
    expect(hub.outbox.pending()).toEqual([])
  })
  it('大模型没把握：记“拿不准，没接”，通知里带上它说的原因', async () => {
    const { hub, decision } = await assessed({}, { sure: false, reason: '没说要不要修' })
    expect(decision).toMatchObject({ kind: 'ignore', reason: [{ code: 'unsure' }] })
    expect(hub.repo.tickets.list()).toEqual([])
    expect(hub.outbox.pending()).toEqual([expect.objectContaining({ kind: 'notice', text: '拿不准要不要接，这次没接：给 fork-api 的导出加 CSV\n\n原因：没说要不要修' })])
  })
  it('Jev 出错不挡路：照样由大模型判断，错误记进审计栏', async () => {
    const { decision, ticket } = await assessed(new Error('451'), {})
    expect(ticket).toBeDefined()
    expect(decision.audit).toMatchObject({ jev: { error: 'Error: 451' } })
  })
  it('大模型出错：记成“没判成”，不建单', async () => {
    const { hub, decision } = await assessed({}, new Error('超时'))
    expect(decision).toMatchObject({ kind: 'unavailable', reason: [{ code: 'judgeFailed' }], audit: { jev: work, error: 'Error: 超时' } })
    expect(hub.repo.tickets.list()).toEqual([])
  })
})
