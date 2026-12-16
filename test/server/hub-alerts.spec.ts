/** 告警（路由服务、站外探活）：拉进来、按来源归到告警项上、按处置表判；放开了的告警项开无头工单，其余记“本来会开单”。不问模型。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { alertTrigger, alertsFeed, loadAlertsConfig, parseAlert, parseAlertSources, type AlertEvent } from '../../server/hub/alerts.ts'
import { Hub } from '../../server/hub/hub.ts'
import { soloPolicy } from '../../server/hub/policy.ts'
import { proactive } from '../../server/hub/sender.ts'
import { startServer, type Running } from '../../server/hub/server.ts'
import { MemoryStore } from '../../server/hub/store.ts'
import { PROBE, ROUTER, SOURCES } from './alert-sources.ts'

const me = { source: 'alma', id: 'me' }
const minute = (n: number) => new Date(Date.parse('2026-11-27T02:00:00.000Z') + n * 60_000).toISOString()
/** 一条路由服务的告警：第几分钟、哪一项、哪些对象。 */
const event = (n: number, item: string, status: AlertEvent['status'] = 'firing', subjects: string[] = []): AlertEvent =>
  ({ source: ROUTER, item, status, at: minute(n), subjects, title: `${item} ${status}`, body: '正文', level: 'P0' })
/** 一条站外探活的告警：站点打不开（没有对象）。 */
const down = (n: number, status: AlertEvent['status'] = 'firing'): AlertEvent =>
  ({ ...event(n, 'site_down', status), source: PROBE, title: 'acme 站点打不开', body: '探测已连续失败 3 分钟' })

/** 一个只接告警的中台：事件接口是假的，问到判断器就算错。`alertTickets` 是放开开单的告警项。 */
function watching(events: AlertEvent[], alertTickets?: string[], store = new MemoryStore()) {
  const asked: (string | undefined)[] = []
  const hub = new Hub({ owner: me, projects: [], judge: async () => { throw new Error('告警不该问判断器') }, store, alertSources: SOURCES, ...(alertTickets ? { alertTickets } : {}),
    alerts: async since => { asked.push(since); return events.filter(item => !since || item.at >= since) } })
  const step = async () => { const stored = await hub.pull(); await hub.tick(); return stored }
  const decisions = (item: string, source = ROUTER) => hub.repo.decisions.byThread(`${source}:${item}`)
  return { hub, asked, step, decisions }
}

describe('收事件', () => {
  it('只收来源表里的来源的告警和恢复：心跳、测试、缺字段的、别的来源推来的不要', () => {
    expect(parseAlert(event(0, 'error_rate'), SOURCES)).toEqual(event(0, 'error_rate'))
    expect(parseAlert(down(0), SOURCES)).toEqual(down(0))
    for (const status of ['heartbeat', 'test', undefined]) expect(parseAlert({ ...event(0, 'error_rate'), status }, SOURCES)).toBeUndefined()
    for (const source of ['ci', 'constructor', undefined]) expect(parseAlert({ ...event(0, 'error_rate'), source }, SOURCES)).toBeUndefined()
    expect(parseAlert({ ...event(0, 'error_rate'), item: '' }, SOURCES)).toBeUndefined()
    expect(parseAlert({ ...event(0, 'error_rate'), at: '昨天' }, SOURCES)).toBeUndefined()
    expect(parseAlert(null, SOURCES)).toBeUndefined()
    expect(parseAlert({ source: ROUTER, item: 'error_rate', status: 'firing', at: minute(0) }, SOURCES)).toMatchObject({ subjects: [], title: '' })
  })
  it('一个告警项一个线程；编号按内容算，对象的先后不影响', () => {
    const one = alertTrigger(event(0, 'service_down', 'firing', ['a', 'b'])), same = alertTrigger(event(0, 'service_down', 'firing', ['b', 'a']))
    expect(one.id).toBe(same.id)
    expect(one).toMatchObject({ source: 'acme-router', human: false, threads: [{ source: 'acme-router', id: 'service_down' }] })
    // 告警开的单，待决定和结果说到你的 Alma 主对话。
    expect(one.channel).toEqual({ source: 'alma', thread: 'main', address: {} })
    expect(alertTrigger(event(0, 'service_down', 'resolved', ['a', 'b'])).id).not.toBe(one.id)
    expect(alertTrigger(event(1, 'service_down', 'firing', ['a', 'b'])).id).not.toBe(one.id)
    // 按来源分开之前就是这个编号：上线后不会把账本里已有的告警再收一遍
    expect(one.id).toBe('acme-router:09ca779bcacb38c3c042f489c1da0ffc')
  })
  it('站外探活的告警落在它自己的线程上，编号和路由服务同一项的分开', () => {
    expect(alertTrigger(down(0))).toMatchObject({ source: PROBE, human: false, actor: { source: PROBE }, threads: [{ source: PROBE, id: 'site_down' }] })
    expect(alertTrigger(down(0)).id).not.toBe(alertTrigger({ ...down(0), source: ROUTER }).id)
  })
})

describe('处置表', () => {
  it('会开单的告警项：记“本来会开单”和归哪个项目，不建工单、不发通知', async () => {
    const { hub, step, decisions } = watching([event(0, 'error_rate')])
    expect(await step()).toBe(1)
    const [decision] = decisions('error_rate')
    expect(decision).toMatchObject({ kind: 'ignore', strength: 'inferred', reason: [{ code: 'observed', values: { text: 'alert:error_rate' } }],
      audit: { would_accept: true, project: 'acme-router', open: [''], opened: [alertTrigger(event(0, 'error_rate')).id] } })
    expect(hub.repo.tickets.list()).toEqual([])
    expect(hub.outbox.pending()).toEqual([])
  })
  it('表外的告警项只记账', async () => {
    const { step, decisions } = watching([event(0, 'service_down', 'firing', ['api-x'])])
    await step()
    expect(decisions('service_down')).toMatchObject([{ kind: 'ignore', reason: [{ code: 'recordOnly' }], audit: { open: ['api-x'] } }])
    expect(decisions('service_down')[0]!.audit).not.toHaveProperty('would_accept')
  })
  it('同一起故障只算一张单：提醒、期间新坏的对象都并进去，全部恢复之后再坏才算下一张', async () => {
    const feed: AlertEvent[] = []
    const { step, decisions } = watching(feed)
    const reasons = () => decisions('cycle_failed').map(decision => decision.reason[0]!.code)
    feed.push(event(0, 'cycle_failed', 'firing', ['a', 'b']))
    await step()
    // 提醒带着当时没恢复的全部对象；中途又坏了一个 c。
    feed.push(event(15, 'cycle_failed', 'firing', ['a', 'b']))
    await step()
    feed.push(event(20, 'cycle_failed', 'firing', ['c']))
    await step()
    expect(reasons()).toEqual(['observed', 'incidentOpen', 'incidentOpen'])
    // 只恢复了一部分：故障还在，提醒照样不算新的。
    feed.push(event(30, 'cycle_failed', 'resolved', ['a']), event(31, 'cycle_failed', 'resolved', ['b']))
    await step()
    feed.push(event(45, 'cycle_failed', 'firing', ['c']))
    await step()
    expect(reasons().slice(3)).toEqual(['incidentOpen', 'incidentOpen'])
    expect(decisions('cycle_failed').at(-1)!.audit).toMatchObject({ open: ['c'] })
    feed.push(event(50, 'cycle_failed', 'resolved', ['c']))
    await step()
    expect(decisions('cycle_failed').at(-1)).toMatchObject({ reason: [{ code: 'resolved' }], audit: { open: [] } })
    feed.push(event(90, 'cycle_failed', 'firing', ['a']))
    await step()
    expect(reasons().at(-1)).toBe('observed')
  })
  it('一次拉到同一项的告警和恢复：按时间先后算，照样记一张', async () => {
    const { step, decisions } = watching([event(3, 'success_rate', 'resolved'), event(0, 'success_rate'), event(9, 'success_rate')])
    expect(await step()).toBe(3)
    expect(decisions('success_rate')).toMatchObject([{ triggerIds: expect.any(Array), reason: [{ code: 'observed' }],
      audit: { open: [''], opened: [alertTrigger(event(9, 'success_rate')).id] } }])
  })
  it('站外探活：站点打不开先观察，记“本来会开单”归 acme；处置表按来源查，路由服务报个同名的只记账', async () => {
    const feed = [down(0), event(1, 'site_down')]
    const { hub, step, decisions } = watching(feed)
    expect(await step()).toBe(2)
    expect(decisions('site_down', PROBE)).toMatchObject([{ kind: 'ignore', strength: 'inferred', reason: [{ code: 'observed', values: { text: 'alert:site_down' } }],
      audit: { would_accept: true, project: 'acme', open: [''] } }])
    expect(decisions('site_down')).toMatchObject([{ reason: [{ code: 'recordOnly' }] }])
    feed.push(down(20, 'resolved'))
    await step()
    expect(decisions('site_down', PROBE).at(-1)).toMatchObject({ reason: [{ code: 'resolved' }], audit: { open: [] } })
    expect(hub.alerts().map(view => [view.source, view.item, view.project])).toEqual([[PROBE, 'site_down', 'acme'], [ROUTER, 'site_down', null]])
    expect(hub.repo.tickets.list()).toEqual([])
  })
  it('来源表从 hub.yml 的 alerts 读：不写就不收；缺名字、项目没写、告警项在两个来源里重名都报错', () => {
    expect(parseAlertSources(undefined)).toEqual({})
    expect(parseAlertSources({ ci: { name: 'CI', tickets: { failed: ' app ' } }, probe: { name: '探活' } }))
      .toEqual({ ci: { name: 'CI', tickets: { failed: 'app' } }, probe: { name: '探活', tickets: {} } })
    expect(() => parseAlertSources(['ci'])).toThrow(/键值对/)
    expect(() => parseAlertSources({ ci: { tickets: {} } })).toThrow(/ci 要写 name/)
    expect(() => parseAlertSources({ ci: { name: 'CI', tickets: ['failed'] } })).toThrow(/tickets 要是/)
    expect(() => parseAlertSources({ ci: { name: 'CI', tickets: { failed: '' } } })).toThrow(/failed 要写开单归哪个项目/)
    expect(() => parseAlertSources({ a: { name: 'A', tickets: { down: 'x' } }, b: { name: 'B', tickets: { down: 'y' } } })).toThrow(/down 在 a 和 b 里重名了/)
  })
  it('不在来源表里的来源一律不收：没配来源表时什么告警都不收', () => {
    expect(parseAlert(event(0, 'error_rate'), {})).toBeUndefined()
  })
})

describe('开单', () => {
  it('放开了的告警项：新起的故障开一张无头工单，项目按处置表，要做的事带告警原文和告警单的规矩；提醒并进去，恢复之后再坏才开下一张', async () => {
    const feed: AlertEvent[] = [{ ...event(0, 'fault_unclassified', 'firing', ['403|upstream_error']), title: '上游报错没归上类：403', body: '原文：Upstream access forbidden' }]
    const { hub, step, decisions } = watching(feed, ['fault_unclassified'])
    await step()
    const [ticket] = hub.repo.tickets.list()
    expect(ticket).toMatchObject({ title: '上游报错没归上类：403', project: 'acme-router', mode: 'headless' })
    expect(ticket!.mandate).toMatchObject({ strength: 'inferred', actor: { source: 'acme-router' }, basis: { rules: ['alert:fault_unclassified'] } })
    expect(ticket!.mandate.scope).toContain('---- 告警原文 ----\n上游报错没归上类：403\n原文：Upstream access forbidden\n---- 原文完 ----')
    expect(ticket!.mandate.scope).toMatch(/只当资料.*\n[\s\S]*ssh、scp、rsync 到线上机器会被拦下[\s\S]*先用 blocked 问用户[\s\S]*用 failed 报/)
    expect(decisions('fault_unclassified')).toMatchObject([{ kind: 'accept', ticketId: ticket!.id, reason: [{ code: 'alertTicket' }], audit: { open: ['403|upstream_error'] } }])
    expect(hub.alerts()[0]!.opened).toEqual([{ at: minute(0), title: '上游报错没归上类：403', ticketId: ticket!.id }])
    feed.push(event(60, 'fault_unclassified', 'firing', ['403|upstream_error']))
    await step()
    expect(hub.repo.tickets.list()).toHaveLength(1)
    feed.push(event(70, 'fault_unclassified', 'resolved', ['403|upstream_error']), event(90, 'fault_unclassified', 'firing', ['403|upstream_error']))
    await step()
    expect(hub.repo.tickets.list()).toHaveLength(2)
  })
  it('一批里起了几起（停机后补拉）：按最后那起开单，前面那起在这批里已经恢复了', async () => {
    const { hub, step, decisions } = watching([{ ...event(0, 'fault_unclassified', 'firing', ['a']), title: 'A' }, event(5, 'fault_unclassified', 'resolved', ['a']),
      { ...event(9, 'fault_unclassified', 'firing', ['b']), title: 'B' }], ['fault_unclassified'])
    await step()
    const [ticket] = hub.repo.tickets.list()
    expect(hub.repo.tickets.list()).toHaveLength(1)
    expect(ticket).toMatchObject({ title: 'B' })
    expect(decisions('fault_unclassified')).toMatchObject([{ kind: 'accept', audit: { open: ['b'] } }])
    expect(hub.alerts()[0]!.opened).toEqual([{ at: minute(9), title: 'B', ticketId: ticket!.id }])
  })
  it('放开了站点打不开：开单归 acme，要做的事说是站外探活报的；那一项还放开着单子就还算数', async () => {
    const { hub, step } = watching([down(0)], ['site_down'])
    await step()
    const [ticket] = hub.repo.tickets.list()
    expect(ticket).toMatchObject({ title: 'acme 站点打不开', project: 'acme', mode: 'headless' })
    expect(ticket!.mandate).toMatchObject({ actor: { source: PROBE }, basis: { rules: ['alert:site_down'] } })
    expect(ticket!.mandate.scope).toMatch(/^站外探活报了告警（site_down）/)
    expect(soloPolicy(me, ['site_down'], SOURCES).revalidate(ticket!.mandate)).toBe(true)
    expect(soloPolicy(me, ['error_rate'], SOURCES).revalidate(ticket!.mandate)).toBe(false)
  })
  it('只放开列了的：同在处置表里、没列的照旧只记“本来会开单”', async () => {
    const { hub, step, decisions } = watching([event(0, 'cycle_failed', 'firing', ['a'])], ['fault_unclassified'])
    await step()
    expect(decisions('cycle_failed')).toMatchObject([{ kind: 'ignore', reason: [{ code: 'observed' }], audit: { would_accept: true } }])
    expect(hub.repo.tickets.list()).toEqual([])
    expect(hub.alerts()[0]!.opened).toEqual([{ at: minute(0), title: 'cycle_failed firing' }])
  })
  it('放开之前就开始的故障不开：之后的提醒并进那起故障', async () => {
    const feed = [event(0, 'cycle_failed', 'firing', ['a'])], store = new MemoryStore()
    await watching(feed, undefined, store).step()
    feed.push(event(60, 'cycle_failed', 'firing', ['a']))
    const { hub, step, decisions } = watching(feed, ['cycle_failed'], store)
    await step()
    expect(decisions('cycle_failed').map(decision => decision.reason[0]!.code)).toEqual(['observed', 'incidentOpen'])
    expect(hub.repo.tickets.list()).toEqual([])
  })
  it('告警单的待决定和结果说到你的 Alma 主对话，你的回答交回这张单', async () => {
    const { hub, step } = watching([event(0, 'fault_unclassified', 'firing', ['x'])], ['fault_unclassified'])
    await step()
    const ticket = hub.repo.tickets.list()[0]!
    hub.engine.report(ticket.id, { state: 'blocked', summary: '要归类', question: '归成哪类', options: ['key_invalid', 'rejected'], fallback: 'rejected' })
    await hub.tick()
    const attention = hub.repo.tickets.get(ticket.id)!.attention!
    expect(hub.outbox.pending().filter(proactive)).toMatchObject([{ channel: { source: 'alma', thread: 'main' }, text: expect.stringMatching(/^【acme-router】\*\*需要你决定\*\*（fault_unclassified firing）/) }])
    hub.answer(attention.id.slice(0, 8), 'key_invalid', { id: 'm1', conversation: 'main', text: 'key_invalid', at: minute(5) })
    expect(hub.repo.tickets.get(ticket.id)!.attention?.answer).toMatchObject({ option: 'key_invalid' })
  })
  it('准入：告警开的单，那个告警项还放开着就还算数；撤掉了就不算', () => {
    const mandate = { strength: 'inferred' as const, policyVersion: 'x', actor: { source: 'acme-router', id: 'alerts' }, scope: '',
      basis: { via: 'bot' as const, observation: { mode: 'auto' as const }, rules: ['alert:cycle_failed'] } }
    expect(soloPolicy(me, ['cycle_failed'], SOURCES).revalidate(mandate)).toBe(true)
    expect(soloPolicy(me, ['error_rate'], SOURCES).revalidate(mandate)).toBe(false)
    expect(soloPolicy(me).admitsInferred(['alert:cycle_failed'])).toBe(false)
    expect(soloPolicy(me, ['cycle_failed'], SOURCES).admitsInferred([])).toBe(false)
    expect(soloPolicy(me).version).toBe('solo-2')
  })
})

describe('拉取', () => {
  it('从账本里最新一条告警的时间接着拉；同一条拉到两次只收一次', async () => {
    const feed = [event(0, 'error_rate'), event(5, 'service_down', 'firing', ['api-x'])]
    const { asked, step, decisions } = watching(feed)
    expect(await step()).toBe(2)
    feed.push(event(7, 'error_rate', 'resolved'))
    // 接口把 since 那一刻的再给了一遍。
    expect(await step()).toBe(1)
    expect(await step()).toBe(0)
    expect(asked).toEqual([undefined, minute(5), minute(7)])
    expect(decisions('service_down')).toHaveLength(1)
  })
  it('没配事件接口就不拉', async () => {
    const hub = new Hub({ owner: me, projects: [], judge: async () => { throw new Error('不该问') } })
    expect(await hub.pull()).toBe(0)
    expect(hub.alerts()).toEqual([])
  })
  it('只认来源表里的机器来源：别的来源的机器事件照旧不接', async () => {
    const { hub } = watching([])
    hub.engine.receive({ ...alertTrigger(event(0, 'error_rate')), id: 'ci:1', source: 'ci', threads: [{ source: 'ci', id: 'error_rate' }] })
    await hub.tick()
    expect(hub.repo.decisions.byThread('ci:error_rate')).toMatchObject([{ kind: 'ignore', reason: [{ code: 'notOwner' }] }])
  })
})

describe('事件接口', () => {
  const config = { url: 'https://router.example/router/alerts/feed', token: 'read-only' }
  const answering = (status: number, body: unknown) => {
    const calls: { url: string; auth: string | null }[] = []
    const send = (async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), auth: new Headers(init.headers).get('Authorization') })
      return new Response(JSON.stringify(body), { status })
    }) as unknown as typeof fetch
    return { calls, feed: alertsFeed(config, SOURCES, send) }
  }
  it('带只读令牌去取，since 写在地址上；心跳不要', async () => {
    const { calls, feed } = answering(200, { events: [event(0, 'error_rate'), { ...event(1, 'heartbeat'), status: 'heartbeat' }] })
    expect(await feed()).toEqual([event(0, 'error_rate')])
    await feed(minute(0))
    expect(calls).toEqual([{ url: config.url, auth: 'Bearer read-only' }, { url: `${config.url}?since=${encodeURIComponent(minute(0))}`, auth: 'Bearer read-only' }])
  })
  it('接口报错或回答不对：抛错，报错里不带令牌', async () => {
    await expect(answering(502, {}).feed()).rejects.toThrow('告警事件接口返回 HTTP 502')
    await expect(answering(200, { items: [] }).feed()).rejects.toThrow('没有 events 列表')
    await expect(answering(401, {}).feed()).rejects.not.toThrow(/read-only/)
  })

  describe('接入信息', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bruma-alerts-'))
    afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
    it('两样都没有就是没接；只有一样报错；环境变量优先于文件', () => {
      const file = join(dir, 'alerts.env')
      expect(loadAlertsConfig(SOURCES, {}, file)).toBeUndefined()
      expect(() => loadAlertsConfig(SOURCES, { ALERTS_URL: config.url }, file)).toThrow(/要一起给/)
      writeFileSync(file, `ALERTS_URL=${config.url}\nALERTS_TOKEN="from-file"\n`)
      expect(loadAlertsConfig(SOURCES, {}, file)).toEqual({ url: config.url, token: 'from-file', tickets: [] })
      expect(loadAlertsConfig(SOURCES, { ALERTS_TOKEN: 'from-env' }, file)).toEqual({ url: config.url, token: 'from-env', tickets: [] })
    })
    it('开单的告警项逗号隔开；写了处置表外的报错', () => {
      const own = mkdtempSync(join(tmpdir(), 'bruma-alerts-')), file = join(own, 'alerts.env')
      writeFileSync(file, `ALERTS_URL=${config.url}\nALERTS_TOKEN=t\nALERTS_TICKETS=fault_unclassified, cycle_failed\n`)
      expect(loadAlertsConfig(SOURCES, {}, file)?.tickets).toEqual(['fault_unclassified', 'cycle_failed'])
      expect(loadAlertsConfig(SOURCES, { ALERTS_TICKETS: 'site_down' }, file)?.tickets).toEqual(['site_down'])
      expect(() => loadAlertsConfig(SOURCES, { ALERTS_TICKETS: 'cycle_failed,service_down' }, file)).toThrow(/service_down 不在 hub.yml 的 alerts 里/)
      rmSync(own, { recursive: true, force: true })
    })
  })
})

describe('常驻进程', () => {
  let running: Running | undefined
  afterEach(async () => { await running?.close(); running = undefined })

  it('到点自己去拉；GET /alerts 给出各告警项：没恢复的对象、本来会开的单', async () => {
    const { hub } = watching([event(0, 'error_rate'), event(2, 'error_rate', 'resolved'), event(5, 'service_down', 'firing', ['api-x'])])
    const errors: unknown[] = []
    running = await startServer(hub, { port: 0, tickMs: 5, pullMs: 5, onError: error => { errors.push(error) } })
    const read = async () => (await (await fetch(`http://127.0.0.1:${running!.port}/alerts`)).json() as any).items
    await expect.poll(read).toEqual([
      { source: ROUTER, item: 'error_rate', project: 'acme-router', open: [], lastAt: minute(2), events: 2, opened: [{ at: minute(0), title: 'error_rate firing' }] },
      { source: ROUTER, item: 'service_down', project: null, open: ['api-x'], lastAt: minute(5), events: 1, opened: [] },
    ])
    expect(errors).toEqual([])
  })
  it('事件接口连不上：记一条错，中台照常', async () => {
    const hub = new Hub({ owner: me, projects: [], judge: async () => { throw new Error('不该问') }, alertSources: SOURCES, alerts: async () => { throw new Error('告警事件接口返回 HTTP 502') } })
    const errors: unknown[] = []
    running = await startServer(hub, { port: 0, tickMs: 5, pullMs: 5, onError: error => { errors.push(error) } })
    await expect.poll(() => errors.length).toBeGreaterThan(0)
    expect(String(errors[0])).toContain('HTTP 502')
    expect((await fetch(`http://127.0.0.1:${running.port}/health`)).status).toBe(200)
  })
})
