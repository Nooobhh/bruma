/** 收件服务：起一个真的 HTTP 服务（内存库、假的 apprise），像来源和中台那样只通过接口跟它说话。 */
import { afterEach, describe, expect, it } from 'vitest'
import { Inbox, appriseTeller, noticeOf, startInbox, type Notice, type RunningInbox } from '../../server/inbox/inbox.ts'
import { alertsFeed } from '../../server/hub/alerts.ts'
import { appriseChannel } from '../../server/hub/apprise-channel.ts'
import { fixedJudge } from '../../server/hub/config.ts'
import { Hub } from '../../server/hub/hub.ts'
import { Sender } from '../../server/hub/sender.ts'
import { SOURCES } from './alert-sources.ts'
import { startServer } from '../../server/hub/server.ts'

const alert = { title: '服务不可用：api-x', body: 'api-x 没有能用的节点', level: 'P0', status: 'firing', item: 'service_down', at: '2026-11-24T02:00:00.000Z', subjects: ['api-x'], source: 'acme-router' }
let running: RunningInbox | undefined
afterEach(async () => { await running?.close(); running = undefined })

/** `up`：apprise 现在发不发得出去；`now`：收件服务的钟。`told` 是告警那份配置收到的，`notified` 是中台通知那份收到的。 */
async function serve() {
  const state = { up: true, now: Date.parse('2026-11-24T02:00:05.000Z'), version: 'abc1234' }
  const told: Notice[] = [], notified: Notice[] = []
  const inbox = new Inbox(':memory:', () => state.now)
  running = await startInbox({ inbox, port: 0, writeToken: 'write-token-0123456789', readToken: 'read-token-0123456789', version: () => state.version,
    tell: async notice => { if (state.up) told.push(notice); return state.up },
    notify: async notice => { if (state.up) notified.push(notice); return state.up } })
  const base = `http://127.0.0.1:${running.port}`
  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const response = await fetch(base + path, { method, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}), ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() as any }
  }
  const push = (event: unknown, source = 'acme-router') => call('POST', `/in/${source}`, 'write-token-0123456789', event)
  const pull = async (since?: string) => (await call('GET', `/events${since ? `?since=${encodeURIComponent(since)}` : ''}`, 'read-token-0123456789')).body.events as any[]
  return { state, told, notified, call, push, pull }
}

describe('说给人听的话', () => {
  it('和路由服务原来直接发 apprise 时一样：标题带状态和级别，正文带北京时间，类型按状态和级别', () => {
    expect(noticeOf(alert)).toEqual({ title: '【告警 P0】服务不可用：api-x', body: 'api-x 没有能用的节点\n2026/11/24 10:00:00', type: 'failure' })
    expect(noticeOf({ ...alert, level: 'P2' })?.type).toBe('warning')
    expect(noticeOf({ ...alert, status: 'resolved' })).toMatchObject({ title: '【恢复 P0】服务不可用：api-x', type: 'success' })
    expect(noticeOf({ ...alert, status: 'heartbeat' })).toMatchObject({ title: '【心跳 P0】服务不可用：api-x', type: 'info' })
  })
  it('没有标题或状态的只存不说', () => {
    expect(noticeOf({ note: '别的来源的记录' })).toBeUndefined()
    expect(noticeOf({ ...alert, title: '' })).toBeUndefined()
  })
})

describe('收', () => {
  it('存一份、交给 apprise 说一句；中台拉的时候原样给，带上来源', async () => {
    const { told, push, pull } = await serve()
    expect(await push(alert)).toMatchObject({ status: 200, body: { ok: true } })
    expect(told).toEqual([noticeOf(alert)])
    expect(await pull()).toEqual([alert])
    await push({ ...alert, status: 'resolved', at: '2026-11-24T02:09:00.000Z' }, 'probe')
    expect((await pull()).map(event => [event.source, event.status])).toEqual([['acme-router', 'firing'], ['probe', 'resolved']])
  })
  it('通知没发出去：回 502 让来源重发，事件已经存下；重发来的不存第二份，只把没说出去的再说一遍', async () => {
    const { state, told, push, pull } = await serve()
    state.up = false
    expect((await push(alert)).status).toBe(502)
    expect(await pull()).toHaveLength(1)
    state.up = true
    expect((await push(alert)).status).toBe(200)
    expect(told).toHaveLength(1)
    // 来源没收到成功的回话又发了一遍：不重复说。
    expect((await push(alert)).status).toBe(200)
    expect(told).toHaveLength(1)
    expect(await pull()).toHaveLength(1)
  })
  it('令牌不对、来源名不对、不是 JSON 对象、太大：都不收', async () => {
    const { told, call, push, pull } = await serve()
    expect((await call('POST', '/in/acme-router', undefined, alert)).status).toBe(401)
    expect((await call('POST', '/in/acme-router', 'read-token-0123456789', alert)).status).toBe(401)
    expect((await call('POST', '/in/../etc', 'write-token-0123456789', alert)).status).toBe(404)
    expect((await push('[1]')).status).toBe(400)
    expect((await push('不是 JSON')).status).toBe(400)
    expect((await push({ ...alert, body: 'x'.repeat(70_000) })).status).toBe(413)
    expect(told).toEqual([])
    expect(await pull()).toEqual([])
  })
})

describe('给', () => {
  it('要只读令牌：没带的、拿推事件的令牌来的都不给', async () => {
    const { call, push } = await serve()
    await push(alert)
    expect((await call('GET', '/events')).status).toBe(401)
    expect((await call('GET', '/events', 'write-token-0123456789')).status).toBe(401)
  })
  it('按收到的时间给，往前多给 10 分钟：补发来的旧事件（自己的时间早于对方的进度）照样拉得到', async () => {
    const { state, push, pull } = await serve()
    await push(alert)
    // 一小时后补发来一条 01:30 的旧事件；中台的进度已经到 02:00。
    state.now += 3600_000
    await push({ ...alert, item: 'error_rate', at: '2026-11-24T01:30:00.000Z' })
    expect((await pull('2026-11-24T02:00:00.000Z')).map(event => event.item)).toEqual(['service_down', 'error_rate'])
    // 进度推到刚才那条收到的时刻：10 分钟的余量里还有它，一小时前收的那条不再给。
    expect((await pull(new Date(state.now + 5 * 60_000).toISOString())).map(event => event.item)).toEqual(['error_rate'])
    expect(await pull(new Date(state.now + 11 * 60_000).toISOString())).toEqual([])
  })
  it('只留 30 天：再收新事件时清掉更早的', async () => {
    const { state, push, pull } = await serve()
    await push(alert)
    state.now += 31 * 24 * 3600_000
    await push({ ...alert, item: 'error_rate' })
    expect((await pull()).map(event => event.item)).toEqual(['error_rate'])
  })
  it('GET /health 报版本，不用令牌（发布核对和本机探活用）；版本每次现读，发布没重启只换了 VERSION 也报新的', async () => {
    const { call, state } = await serve()
    expect(await call('GET', '/health')).toEqual({ status: 200, body: { ok: true, version: 'abc1234' } })
    state.version = 'def5678'
    expect(await call('GET', '/health')).toEqual({ status: 200, body: { ok: true, version: 'def5678' } })
  })
})

describe('中台的通知', () => {
  it('带中台的令牌 POST /notify：交给中台通知那份配置，不存、不进告警那份', async () => {
    const { told, notified, call, pull } = await serve()
    expect(await call('POST', '/notify', 'read-token-0123456789', { title: '【acme #12】已上线（修复登录）', body: '线上版本 abc1234' }))
      .toEqual({ status: 200, body: { ok: true } })
    expect(notified).toEqual([{ title: '【acme #12】已上线（修复登录）', body: '线上版本 abc1234', type: 'info' }])
    expect(told).toEqual([])
    expect(await pull()).toEqual([])
  })
  it('发不出去回 502 让中台重发；令牌不对、缺正文的不收', async () => {
    const { state, notified, call } = await serve()
    state.up = false
    expect((await call('POST', '/notify', 'read-token-0123456789', { title: 't', body: 'b' })).status).toBe(502)
    state.up = true
    expect((await call('POST', '/notify', 'write-token-0123456789', { title: 't', body: 'b' })).status).toBe(401)
    expect((await call('POST', '/notify', undefined, { title: 't', body: 'b' })).status).toBe(401)
    expect((await call('POST', '/notify', 'read-token-0123456789', { title: 't', body: ' ' })).status).toBe(400)
    expect((await call('POST', '/notify', 'read-token-0123456789', '[1]')).status).toBe(400)
    expect(notified).toEqual([])
  })
  it('没配中台通知那份（不给 notify）就没有这个接口', async () => {
    const inbox = new Inbox(':memory:')
    running = await startInbox({ inbox, port: 0, writeToken: 'write-token-0123456789', readToken: 'read-token-0123456789', tell: async () => true })
    const response = await fetch(`http://127.0.0.1:${running.port}/notify`, { method: 'POST', headers: { Authorization: 'Bearer read-token-0123456789' }, body: '{"title":"t","body":"b"}' })
    expect(response.status).toBe(404)
  })
  it('notify: apprise 的中台：执行方提了问题，发送方经收件服务把它发出去，发件箱清空；执行方取不到、不再发一遍', async () => {
    const { state, notified } = await serve()
    const hub = new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: fixedJudge({ project: null, mode: 'headless' }) })
    // 地址和 bin/bruma.mjs 一样从拉告警的地址推出来。
    const feed = `http://127.0.0.1:${running!.port}/events`
    const sender = new Sender(hub.outbox, appriseChannel({ url: new URL('notify', feed).href, token: 'read-token-0123456789' }), { log: () => {} })
    const server = await startServer(hub, { port: 0, tickMs: 60_000, sender })
    try {
      const call = async (method: string, path: string, body?: unknown) => (await fetch(`http://127.0.0.1:${server.port}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<any>
      const { ticket } = await call('POST', '/requests', { id: 'm1', text: '整理一份资料' })
      await call('POST', '/jobs/claim', { worker: 'w' })
      await call('POST', `/tickets/${ticket.id}/started`, {})
      const blocked = await call('POST', `/tickets/${ticket.id}/report`, { state: 'blocked', summary: '范围没定', question: '要英文资料吗', options: ['要', '不要'] })
      const id = blocked.ticket.attention.id.slice(0, 8)
      await expect.poll(() => notified).toEqual([{ title: '需要你决定（整理一份资料）', body: `要英文资料吗\n\n- 要\n- 不要\n\n编号 ${id}`, type: 'info' }])
      await expect.poll(() => hub.outbox.pending()).toEqual([])
      // apprise 发不出去时通知留在发件箱里，但不给执行方。
      state.up = false
      await call('POST', '/notices', { key: 'k1', text: '**交付出错**（x）' })
      await expect.poll(() => hub.outbox.pending().length).toBe(1)
      expect((await call('GET', '/outbox')).messages).toEqual([])
    } finally { await server.close() }
  })
})

describe('交给 apprise', () => {
  const answering = (status: number | Error) => {
    const calls: { url: string; body: unknown }[] = []
    const send = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) })
      if (status instanceof Error) throw status
      return new Response('{}', { status })
    }) as unknown as typeof fetch
    return { calls, tell: appriseTeller('http://127.0.0.1:8000/notify/acme', send) }
  }
  it('POST 三项过去；它回 424（有渠道没推出去）或连不上都算没发出去', async () => {
    const ok = answering(200), notice = noticeOf(alert)!
    expect(await ok.tell(notice)).toBe(true)
    expect(ok.calls).toEqual([{ url: 'http://127.0.0.1:8000/notify/acme', body: notice }])
    expect(await answering(424).tell(notice)).toBe(false)
    expect(await answering(new Error('ECONNREFUSED')).tell(notice)).toBe(false)
  })
  it('要按 Markdown 发的（中台通知）带上 format', async () => {
    const calls: unknown[] = []
    const send = (async (_url: string, init: RequestInit) => { calls.push(JSON.parse(String(init.body))); return new Response('{}', { status: 200 }) }) as unknown as typeof fetch
    expect(await appriseTeller('http://127.0.0.1:8000/notify/bruma', send, 'markdown')({ title: 't', body: '**b**', type: 'info' })).toBe(true)
    expect(calls).toEqual([{ title: 't', body: '**b**', type: 'info', format: 'markdown' }])
  })
})

describe('和中台对上', () => {
  it('来源推给收件服务，中台带只读令牌来拉：来源表里的收下、按来源和处置表记账，别的来源不收；余量里重复给的那几条不会收第二次', async () => {
    const { state, push } = await serve()
    const hub = new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: async () => { throw new Error('告警不该问判断器') },
      alertSources: SOURCES, alerts: alertsFeed({ url: `http://127.0.0.1:${running!.port}/events`, token: 'read-token-0123456789' }, SOURCES) })
    await push({ ...alert, item: 'error_rate', title: '错误率极高', subjects: [] })
    await push(alert)
    await push({ ...alert, status: 'heartbeat', item: 'heartbeat' })
    await push({ ...alert, item: 'site_down', title: 'acme 站点打不开', subjects: [] }, 'acme-probe')
    await push({ ...alert, item: 'build_failed' }, 'ci')
    expect(await hub.pull()).toBe(3)
    await hub.tick()
    expect(hub.alerts()).toMatchObject([
      { source: 'acme-router', item: 'error_rate', project: 'acme-router', open: [''], opened: [{ title: '错误率极高' }] },
      { source: 'acme-router', item: 'service_down', project: null, open: ['api-x'], opened: [] },
      { source: 'acme-probe', item: 'site_down', project: 'acme', open: [''], opened: [{ title: 'acme 站点打不开' }] },
    ])
    state.now += 60_000
    await push({ ...alert, item: 'error_rate', status: 'resolved', subjects: [], at: '2026-11-24T02:05:00.000Z' })
    expect(await hub.pull()).toBe(1)
    expect(await hub.pull()).toBe(0)
    await hub.tick()
    expect(hub.alerts()[0]).toMatchObject({ item: 'error_rate', open: [], events: 2 })
  })
  it('中台拿错令牌：拉不到，报错里不带令牌', async () => {
    await serve()
    const feed = alertsFeed({ url: `http://127.0.0.1:${running!.port}/events`, token: 'wrong-token-0123456789' }, SOURCES)
    await expect(feed()).rejects.toThrow('告警事件接口返回 HTTP 401')
  })
})
