/** Alma 的会话休眠：读休眠列表、叫醒的接口怎么调，`waking` 包过的 herdr 怎么报睡着的会话、发话前怎么叫醒。Alma 和 herdr 都是假的。 */
import { describe, expect, it } from 'vitest'
import { almaSleep, waking, type Asleep, type Sleep } from '../../mac/executor/sleep.ts'
import type { Herdr, Pane } from '../../mac/executor/herdr.ts'

/** 假的 herdr：会话由测试来改；`sent` 记下发进去的话。 */
function fakeHerdr(list: Pane[]) {
  const panes = new Map(list.map(pane => [pane.id, pane]))
  const sent: { pane: string; text: string }[] = []
  const herdr = {
    panes: async () => new Map([...panes].map(([id, pane]) => [id, { ...pane }])),
    send: async (pane: string, text: string) => { sent.push({ pane, text }) },
    read: async () => '',
  } as unknown as Herdr
  return { panes, sent, herdr }
}

/** 假的休眠：`asleep` 里的会话睡着；叫醒时 `rise` 决定 agent 回不回来，`broken` 时 Alma 读不了。 */
function fakeSleep(herdr: ReturnType<typeof fakeHerdr>, asleep: Map<string, Asleep>) {
  const state = { broken: false, rise: true, reads: 0 }
  const woken: string[] = []
  const sleep: Sleep = {
    asleep: async () => { state.reads++; if (state.broken) throw new Error('fetch failed'); return new Map(asleep) },
    wake: async pane => {
      woken.push(pane)
      asleep.delete(pane)
      if (state.rise) Object.assign(herdr.panes.get(pane)!, { agent: 'claude-code', status: 'idle' })
    },
  }
  return { state, woken, sleep }
}

const shell = (id: string): Pane => ({ id, agent: null, status: '', cwd: '/p' })
const working = (id: string): Pane => ({ id, agent: 'claude-code', status: 'working', cwd: '/p' })

describe('认得 Alma 休眠的 herdr', () => {
  it('睡着的会话报成在、空闲，带上会话编号；醒着的、herdr 里没有的、agent 又起来了的不动', async () => {
    const h = fakeHerdr([shell('hc:t1'), working('hc:t2'), shell('hc:t3')])
    const { sleep } = fakeSleep(h, new Map([['hc:t1', { agent: 'claude', session: 's-1' }], ['hc:t2', { agent: 'claude', session: 's-2' }], ['hc:t9', { agent: 'codex', session: 's-9' }]]))
    const panes = await waking(h.herdr, sleep).panes()
    expect([...panes.values()]).toEqual([
      { id: 'hc:t1', agent: 'claude', status: 'idle', cwd: '/p', asleep: true, session: 's-1' },
      working('hc:t2'),
      shell('hc:t3'),
    ])
  })

  it('往睡着的会话发话：先叫醒，等 agent 起来、空下来再发；醒着的直接发，不去叫', async () => {
    const h = fakeHerdr([shell('hc:t1'), working('hc:t2')])
    const s = fakeSleep(h, new Map([['hc:t1', { agent: 'claude', session: 's-1' }]]))
    const logs: string[] = []
    const herdr = waking(h.herdr, s.sleep, { log: line => { logs.push(line) }, pause: async () => {} })
    await herdr.send('hc:t1', '你派的活上线了')
    await herdr.send('hc:t2', '再看一眼')
    expect(s.woken).toEqual(['hc:t1'])
    expect(h.sent).toEqual([{ pane: 'hc:t1', text: '你派的活上线了' }, { pane: 'hc:t2', text: '再看一眼' }])
    expect(logs).toEqual(['叫醒了 Alma 休眠的会话 hc:t1'])
    // 没睡着的叫一声什么都不做。
    await herdr.wake!('hc:t2')
    expect(s.woken).toEqual(['hc:t1'])
  })

  it('叫不醒（Alma 起 agent 失败、起了一分钟还没好）：不发，之后按不在了办，不再去叫', async () => {
    const h = fakeHerdr([shell('hc:t1'), shell('hc:t2')])
    const asleep = new Map([['hc:t1', { agent: 'claude', session: 's-1' }], ['hc:t2', { agent: 'claude', session: 's-2' }]])
    const s = fakeSleep(h, asleep)
    s.sleep.wake = async pane => { s.woken.push(pane); if (pane === 'hc:t1') throw new Error('start_failed') }
    const logs: string[] = []
    let paused = 0
    const herdr = waking(h.herdr, s.sleep, { log: line => { logs.push(line) }, pause: async () => { paused++ } })
    await expect(herdr.send('hc:t1', 'x')).rejects.toThrow('没能叫醒 Alma 休眠的会话 hc:t1，之后按不在了办：start_failed')
    await expect(herdr.wake!('hc:t2')).rejects.toThrow('叫醒后 60 秒 agent 还没准备好')
    expect(paused).toBe(60)
    expect(h.sent).toEqual([])
    expect(logs).toHaveLength(2)
    // Alma 那边还记着它们睡着，这边已经当它们不在了：报成只剩 shell，不再去叫。
    expect((await herdr.panes()).get('hc:t1')).toEqual(shell('hc:t1'))
    await herdr.wake!('hc:t1')
    await herdr.send('hc:t2', 'y')
    expect(s.woken).toEqual(['hc:t1', 'hc:t2'])
    expect(h.sent).toEqual([{ pane: 'hc:t2', text: 'y' }])
  })

  it('读不了 Alma 的休眠列表（没开、接口变了）：照没有睡着的办，只记一次，读得到了再记下一次', async () => {
    const h = fakeHerdr([shell('hc:t1')])
    const s = fakeSleep(h, new Map([['hc:t1', { agent: 'claude', session: 's-1' }]]))
    const logs: string[] = []
    const herdr = waking(h.herdr, s.sleep, { log: line => { logs.push(line) } })
    s.state.broken = true
    expect((await herdr.panes()).get('hc:t1')).toEqual(shell('hc:t1'))
    await herdr.send('hc:t1', 'x')
    expect(s.woken).toEqual([])
    expect(logs).toEqual(['读不了 Alma 的休眠列表，睡着的会话先按不在了办：fetch failed'])
    s.state.broken = false
    expect((await herdr.panes()).get('hc:t1')?.asleep).toBe(true)
    s.state.broken = true
    await herdr.panes()
    expect(logs).toHaveLength(2)
  })
})

describe('Alma 的休眠接口', () => {
  /** 假的 Alma：记下请求，按路径回。 */
  function fakeAlma(replies: Record<string, { status?: number; body: unknown }>) {
    const calls: { method: string; path: string; body?: unknown }[] = []
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname
      calls.push({ method: init?.method ?? 'GET', path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) })
      const reply = replies[path] ?? { status: 404, body: { error: 'Not found' } }
      return Response.json(reply.body, { status: reply.status ?? 200 })
    }) as typeof fetch
    return { calls, send }
  }

  it('休眠列表只认已经睡着、记着会话编号的；叫醒按会话编号发', async () => {
    const alma = fakeAlma({
      '/api/herdr/sleeping': { body: { panes: [
        { pane_id: 'hc:t4z', agent: 'claude', agent_session: { agent: 'claude', kind: 'id', value: 'd7a4' }, args: ['--dangerously-skip-permissions'], cwd: '/p', asleep: true },
        { pane_id: 'hc:t50', agent: 'codex', agent_session: { agent: 'codex', kind: 'id', value: 'th-1' }, asleep: false },
        { pane_id: 'hc:t51', agent: 'claude', asleep: true },
      ] } },
      '/api/herdr/wake': { body: { ok: true } },
    })
    const sleep = almaSleep('http://alma/', alma.send)
    expect([...await sleep.asleep()]).toEqual([['hc:t4z', { agent: 'claude', session: 'd7a4' }]])
    await sleep.wake('hc:t4z')
    expect(alma.calls).toEqual([{ method: 'GET', path: '/api/herdr/sleeping' }, { method: 'POST', path: '/api/herdr/wake', body: { pane: 'hc:t4z' } }])
  })

  it('读不懂、Alma 报错都抛出来，带上 Alma 说的原因', async () => {
    const odd = almaSleep('http://alma', fakeAlma({ '/api/herdr/sleeping': { body: { sleeping: [] } } }).send)
    await expect(odd.asleep()).rejects.toThrow('Alma 的休眠列表读不懂')
    const failing = almaSleep('http://alma', fakeAlma({ '/api/herdr/wake': { status: 500, body: { error: { code: 'start_failed', message: 'claude 起不来' } } } }).send)
    await expect(failing.wake('hc:t1')).rejects.toThrow('Alma /api/herdr/wake：claude 起不来')
  })
})
