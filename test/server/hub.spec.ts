/** 中台装配里场景 1 没走到的分支：不接、拿不准、判断器出错、不是你本人。 */
import { describe, expect, it } from 'vitest'
import { Hub, byPrefix } from '../../server/hub/hub.ts'
import { proactive } from '../../server/hub/sender.ts'
import type { Judge, Judgement } from '../../server/hub/assessor.ts'
import type { Project } from '../../server/hub/projects.ts'

const me = { source: 'alma', id: 'me' }
const projects: Project[] = [{ name: 'acme', description: 'API 网关', host: 'mac', path: '/p/acme' }]
const sure: Judgement = { work: { value: true, p: 0.97 }, project: { value: 'acme', p: 0.93 }, mode: { value: 'headless', p: 0.95 } }
const message = (text: string) => ({ id: 'm1', conversation: 'main', at: '2026-11-14T03:00:00Z', text })

async function judged(judgement: Partial<Judgement> | Error, text = '把 acme 的依赖升一下') {
  let calls = 0
  const judge: Judge = async () => { calls++; if (judgement instanceof Error) throw judgement; return { ...sure, ...judgement } }
  const hub = new Hub({ owner: me, projects, judge })
  hub.request(message(text))
  await hub.tick()
  const [decision] = hub.repo.decisions.byThread('alma:m1')
  return { hub, decision: decision!, calls: () => calls, ticket: decision?.ticketId ? hub.repo.tickets.get(decision.ticketId) : undefined }
}

describe('研判器', () => {
  it('把握十足：接单，项目和执行方式照判断器说的', async () => {
    const { ticket } = await judged({})
    expect(ticket).toMatchObject({ project: 'acme', mode: 'headless' })
  })
  it('不属于任何项目：照样接，工单不带项目', async () => {
    const { ticket } = await judged({ project: { value: null, p: 0.9 } })
    expect(ticket).toBeDefined()
    expect(ticket).not.toHaveProperty('project')
  })
  it('执行方式拿不准：走持续对话', async () => {
    const { ticket } = await judged({ mode: { value: 'headless', p: 0.6 } })
    expect(ticket?.mode).toBe('herdr')
  })
  it('很确定不是要做的事：记一条“不接”，不建单，不打扰你', async () => {
    const { hub, decision } = await judged({ work: { value: false, p: 0.95 } }, '今天真冷')
    expect(decision).toMatchObject({ kind: 'ignore', reason: [{ code: 'notWork' }] })
    expect(hub.repo.tickets.list()).toEqual([])
    expect(hub.outbox.pending()).toEqual([])
  })
  it.each([
    ['要不要做拿不准', { work: { value: true, p: 0.6 } }],
    ['“不做”也拿不准', { work: { value: false, p: 0.6 } }],
    ['哪个项目拿不准', { project: { value: 'acme', p: 0.5 } }],
    ['项目不在登记表里', { project: { value: 'nowhere', p: 0.99 } }],
  ] satisfies [string, Partial<Judgement>][])('%s：记一条“拿不准，没接”，概率留在审计栏，并通知你', async (_name, judgement) => {
    const { hub, decision } = await judged(judgement)
    expect(decision).toMatchObject({ kind: 'ignore', reason: [{ code: 'unsure' }], audit: { judgement } })
    expect(hub.repo.tickets.list()).toEqual([])
    expect(hub.outbox.pending()).toEqual([expect.objectContaining({ kind: 'notice', text: '拿不准要不要接，这次没接：把 acme 的依赖升一下' })])
    await hub.tick()
    expect(hub.outbox.pending()).toHaveLength(1)
  })
  it('判断器出错：记成“没判成”，不建单', async () => {
    const { hub, decision } = await judged(new Error('451'))
    expect(decision).toMatchObject({ kind: 'unavailable', reason: [{ code: 'judgeFailed' }], audit: { error: 'Error: 451' } })
    expect(hub.repo.tickets.list()).toEqual([])
  })
})

describe('准入', () => {
  it('不是你本人写的消息，不问判断器，直接不接', async () => {
    let calls = 0
    const hub = new Hub({ owner: me, projects, judge: async () => { calls++; return sure } })
    hub.engine.receive({ id: 'gh:1', source: 'github', threads: [{ source: 'github', id: 'owner/acme#3' }], actor: { source: 'github', id: 'someone' },
      human: true, at: '2026-11-14T03:00:00Z', text: '顺手把首页也改了吧', meta: {} })
    await hub.tick()
    expect(calls).toBe(0)
    expect(hub.repo.decisions.byThread('github:owner/acme#3')).toEqual([expect.objectContaining({ kind: 'ignore', reason: [{ code: 'notOwner', triggerId: 'gh:1' }] })])
  })
})

describe('短编号', () => {
  const items = ['abcdef0123456789', 'abcdef01ffffffff', '1234567890abcdef']
  const find = (wanted: string) => byPrefix(items, item => item, wanted)
  it('写全了或者开头 8 位只对上一个：找得到', () => {
    expect(find('1234567890abcdef')).toBe(items[2])
    expect(find('12345678')).toBe(items[2])
    expect(find('abcdef012')).toBe(items[0])
  })
  it('对上不止一个不猜，写得太短不认，对不上就是没有', () => {
    expect(find('abcdef01')).toBeUndefined()
    expect(find('1234567')).toBeUndefined()
    expect(find('ffffffff')).toBeUndefined()
  })
})

describe('待决定的回答', () => {
  it('编号对不上任何没结束的工单：拒收', () => {
    const hub = new Hub({ owner: me, projects, judge: async () => sure })
    expect(() => hub.answer('nope', '重试', message('重试'))).toThrow(/no such open question/)
  })
})

describe('待决定的默认选项和提醒', () => {
  async function asked(fallback?: string) {
    let now = Date.parse('2026-11-19T02:00:00Z')
    const judge: Judge = async () => sure
    const hub = new Hub({ owner: me, projects, judge, now: () => new Date(now).toISOString() })
    hub.request(message('把 acme 的依赖升一下'))
    await hub.tick()
    const ticket = hub.repo.tickets.open()[0]!
    hub.engine.report(ticket.id, { state: 'blocked', summary: '要改表', question: '现在改表吗', options: ['现在', '晚上'], ...(fallback ? { fallback } : {}) })
    await hub.tick()
    // 只看发送方会主动推给你的：排进发件箱却不会被推送的，等于没发。
    const texts = () => hub.outbox.pending().filter(proactive).map(item => item.text)
    return { hub, ticket, texts, advance: async (ms: number) => { now += ms; await hub.tick() } }
  }
  it('带默认的待决定：通知里写明几点前不回就按默认；到点按默认继续，告诉你一声，只说一次', async () => {
    const { hub, ticket, texts, advance } = await asked('晚上')
    const notice = texts().find(text => text.startsWith('【acme】**需要你决定**'))!
    // 只有标题、问题、选项、推荐和编号：这张单在做什么、卡在哪不往通知里写。
    expect(notice.split('\n\n').slice(0, -1)).toEqual(['【acme】**需要你决定**（把 acme 的依赖升一下）', '现在改表吗', '- 现在\n- 晚上', '推荐：晚上。13:00 前不回，就按它继续',
      `编号 \`${hub.repo.tickets.get(ticket.id)!.attention!.id.slice(0, 8)}\``])
    expect(notice).toMatch(/<!-- 给 Alma：.*bruma answer [0-9a-f]{8} "<选项原文>"/)
    await advance(3 * 60 * 60_000 - 1_000)
    expect(hub.repo.tickets.get(ticket.id)!.attention).not.toHaveProperty('lapsed')
    await advance(2_000)
    expect(hub.repo.tickets.get(ticket.id)!.attention?.lapsed?.option).toBe('晚上')
    expect(texts().filter(text => text.startsWith('【acme】**按默认继续了**'))).toEqual(['【acme】**按默认继续了**（把 acme 的依赖升一下）\n\n选了：晚上'])
    await advance(60_000)
    expect(texts().filter(text => text.startsWith('【acme】**按默认继续了**'))).toHaveLength(1)
    expect(texts().some(text => text.startsWith('【acme】**还在等你决定**'))).toBe(false)
  })
  it('等多久可以配：5 分钟就 5 分钟后按默认继续', async () => {
    let now = Date.parse('2026-11-19T02:00:00Z')
    const hub = new Hub({ owner: me, projects, judge: async () => sure, now: () => new Date(now).toISOString(), waitMs: 5 * 60_000 })
    hub.request(message('把 acme 的依赖升一下'))
    await hub.tick()
    const ticket = hub.repo.tickets.open()[0]!
    hub.engine.report(ticket.id, { state: 'blocked', summary: 's', question: 'q', options: ['a', 'b'], fallback: 'b' })
    now += 5 * 60_000 + 1_000
    await hub.tick()
    expect(hub.repo.tickets.get(ticket.id)!.attention?.lapsed?.option).toBe('b')
  })
  it('没带默认的（高风险）：永远等你；问了 3 小时提醒一次，之后每天一次，不重复', async () => {
    const { hub, ticket, texts, advance } = await asked()
    expect(texts().find(text => text.startsWith('【acme】**需要你决定**'))).not.toContain('按默认')
    await advance(3 * 60 * 60_000 - 1_000)
    expect(texts().filter(text => text.startsWith('【acme】**还在等你决定**'))).toHaveLength(0)
    await advance(2_000)
    await advance(60_000)
    expect(texts().filter(text => text.startsWith('【acme】**还在等你决定**'))).toHaveLength(1)
    await advance(24 * 60 * 60_000)
    expect(texts().filter(text => text.startsWith('【acme】**还在等你决定**'))).toHaveLength(2)
    expect(hub.repo.tickets.get(ticket.id)!.attention).not.toHaveProperty('lapsed')
  })
})
