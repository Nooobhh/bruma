/** 上线后告诉派活方：ship 记提交（shipment.ts），执行方把结果发回派活会话、到点归档统筹做完的子会话（executor/dispatch.ts）。统筹的登记、herdr、Alma 都是假的，记录放临时目录。 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { listLingers, listNotes, listShipments, listStops, noteDispatch, noteGate, noteStop, shipmentOf } from '../../mac/hooks/handoff.mjs'
import type { LeadThread } from '../../mac/hooks/guard.mjs'
import { SHIP_DEADLINE_MS, noteShipment, shipBlocked } from '../../mac/cli/shipment.ts'
import { Dispatch } from '../../mac/executor/dispatch.ts'
import { almaArchive, type Archived } from '../../mac/executor/lead.ts'
import type { Herdr, Pane } from '../../mac/executor/herdr.ts'
import { waking } from '../../mac/executor/sleep.ts'
import type { Shipped } from '../../mac/cli/ship.ts'

const T0 = Date.parse('2026-11-26T02:00:00Z')
const MIN = 60_000
const lane = { lane: 'full', reason: 'x', files: 1, lines: 1 } as any

/** `threads` 是统筹派出去的子会话（会被测试改）；`wrap` 给假的 herdr 包一层（比如认得 Alma 休眠的）。 */
function world(threads: LeadThread[] = [], wrap: (herdr: Herdr) => Herdr = herdr => herdr) {
  const handoff = mkdtempSync(join(tmpdir(), 'bruma-dispatch-'))
  const state = { noticeDown: false, now: T0, alma: 'ok' as 'ok' | 'down' | 'shell' }
  const panes = new Map<string, Pane>()
  /** 已经结束的终端（程序都退出了、记录还在）：只有要了 `all` 才列。 */
  const finished = new Set<string>()
  const pane = (address: string, status = 'idle', agent: string | null = 'claude-code') => { panes.set(`hc:${address}`, { id: `hc:${address}`, agent, status, cwd: '/p' }) }
  const parents = new Map<string, string>()
  const herdrDown = { parent: false }
  const sent: { to: string; text: string }[] = []
  const notices: { key: string; text: string }[] = []
  const logs: string[] = []
  const archived: string[] = []
  const closed: string[] = []
  const herdr = {
    panes: async (all = false) => new Map([...panes].filter(([id]) => all || !finished.has(id))),
    send: async (to: string, text: string) => { sent.push({ to, text }) },
    parent: async (of: string) => { if (herdrDown.parent) throw new Error('terminal.get timed out'); return parents.get(of) },
    close: async (of: string) => { closed.push(of); panes.delete(of) },
  } as unknown as Herdr
  // Alma 归档：记下会话再关掉标签页，herdr 里就没有它了。
  const archive = async (of: string): Promise<Archived> => {
    if (state.alma === 'down') throw new Error('herdr is not running')
    if (state.alma === 'shell') return 'shell'
    archived.push(of); panes.delete(of)
    return 'archived'
  }
  const make = () => new Dispatch({ herdr: wrap(herdr), threads: () => threads.map(thread => ({ ...thread })), archive, handoff, now: () => state.now, log: line => { logs.push(line) },
    notice: async (key, text) => { if (state.noticeDown) throw new Error('中台连不上'); notices.push({ key, text }) }, stage: async () => '审查' })
  const ship = (worker: string, done: Shipped) => noteShipment(done, { terminal: worker, threads: () => threads, parent: async of => parents.get(of), handoff, now: () => state.now })
  return { handoff, threads, herdrDown, state, pane, finished, parents, sent, notices, logs, archived, closed, dispatch: make(), make, ship }
}
/** 统筹 `lead` 开的子会话 `worker`；默认统筹是本机 herdr 里的 t37。 */
const thread = (worker: string, lead = 'herdr:hc:t37', archived = false): LeadThread => ({ ref: `herdr:hc:${worker}`, lead, archived, created: T0 - 60 * MIN })
const handed = (repo: string, branch: string, number: number): Shipped => ({ kind: 'handed', lane, repo, branch, url: `https://github.com/${repo}/pull/${number}`, opened: true })
const landed = (repo: string, commit: string, publishes = true): Shipped => ({ kind: 'landed', lane, repo, branch: 'feat/x', commit, base: 'main', publishes })
const live = { kind: 'live', detail: '已上线，线上版本 abc1234' } as const

describe('ship 时记下这次提交是谁派的', () => {
  it('统筹开的子会话：派活方是统筹，2 小时后到期', async () => {
    const w = world([thread('t3c')])
    const record = await w.ship('t3c', handed('owner/router', 'feat/score', 10))
    expect(record).toMatchObject({ id: 'owner/router#feat/score', pr: 10, worker: 't3c', dispatcher: 't37', state: 'waiting' })
    expect(Date.parse(record!.deadline) - T0).toBe(SHIP_DEADLINE_MS)
  })

  it('统筹排最前；别的按往这个终端发过话的、再按父终端；Alma 对话当的统筹没有终端，按别的找', async () => {
    const w = world([thread('t3c'), thread('t3d', 'alma:th_1')])
    noteDispatch({ key: 'terminal:t3c', dispatcher: 't40', agent: 'claude', at: 'x' }, w.handoff)
    expect((await w.ship('t3c', handed('owner/app', 'feat/a', 1)))?.dispatcher, '统筹开的，别的会话往里发过话也还是统筹派的').toBe('t37')
    expect(await w.ship('t3d', handed('owner/app', 'feat/b', 2))).toBeUndefined()
    noteDispatch({ key: 'terminal:t3d', dispatcher: 't40', agent: 'claude', at: 'x' }, w.handoff)
    expect((await w.ship('t3d', handed('owner/app', 'feat/b', 2)))?.dispatcher).toBe('t40')
    w.parents.set('hc:t3k', 'hc:t41')
    expect((await w.ship('t3k', handed('owner/app', 'feat/c', 3)))?.dispatcher).toBe('t41')
  })

  it('不记的：不在 herdr 里、中台的工单分支、找不到派活方、没成功的 ship', async () => {
    const w = world([thread('t3c')])
    expect(await noteShipment(handed('owner/app', 'feat/a', 1), { terminal: undefined, threads: () => w.threads, parent: async () => undefined, handoff: w.handoff })).toBeUndefined()
    expect(await w.ship('t3c', handed('owner/app', 'bruma/abcd1234', 1))).toBeUndefined()
    expect(await w.ship('t9', handed('owner/app', 'feat/a', 1))).toBeUndefined()
    expect(await w.ship('t3c', { kind: 'needs-pr', lane, branch: 'feat/a' })).toBeUndefined()
    expect(listShipments(w.handoff)).toEqual([])
  })

  it('直接合入：要发布的等上线，不用发布的当场算上线；同一个 PR 再 ship 不重新计时', async () => {
    const w = world()
    noteDispatch({ key: 'terminal:t3c', dispatcher: 't37', agent: 'claude', at: 'x' }, w.handoff)
    expect(await w.ship('t3c', landed('owner/app', 'aaa'))).toMatchObject({ id: 'owner/app@aaa', commit: 'aaa', state: 'waiting' })
    expect(await w.ship('t3c', landed('owner/app', 'bbb', false))).toMatchObject({ state: 'live' })
    const first = await w.ship('t3c', handed('owner/app', 'feat/a', 1))
    w.state.now += 3600_000
    expect((await w.ship('t3c', handed('owner/app', 'feat/a', 1)))!.deadline).toBe(first!.deadline)
  })
})

describe('派出去的会话提交前要派活方点头', () => {
  it('统筹没说“提交”拦下；说过之后放行，可以连着提交几个仓库；再停下一轮又要重新点头；没有派活方的不管', async () => {
    const w = world([thread('t3x', 'herdr:hc:t3p')])
    const blocked = () => shipBlocked({ terminal: 't3x', threads: () => w.threads, parent: async () => undefined, handoff: w.handoff })
    expect(await blocked()).toContain('这件活是终端 t3p 派的，它还没说“提交”')
    // 统筹收到的是 Alma 转的最后一句（不经 bruma），要回“提交”这件事得它自己写上。
    expect(await blocked()).toContain('写明“定好后回我一句以‘提交’开头的话')
    noteGate('t3x', { stoppedAt: '2026-11-26T06:00:00Z' }, w.handoff)
    noteGate('t3x', { approvedAt: '2026-11-26T06:05:00Z' }, w.handoff)
    expect(await blocked()).toBeUndefined()
    expect(await blocked()).toBeUndefined()
    noteGate('t3x', { stoppedAt: '2026-11-26T06:20:00Z' }, w.handoff)
    expect(await blocked()).toContain('还没说“提交”')
    expect(await shipBlocked({ terminal: 't9', threads: () => w.threads, parent: async () => undefined, handoff: w.handoff })).toBeUndefined()
    expect(await shipBlocked({ terminal: undefined, threads: () => w.threads, parent: async () => undefined, handoff: w.handoff })).toBeUndefined()
  })
})

describe('交付有了结果，告诉派活方', () => {
  it('统筹的子会话一次提交：上线了、它没在干活，给统筹发一条汇总，提醒做完了就标归档；不重复发', async () => {
    const w = world([thread('t3c')])
    w.pane('t3c'); w.pane('t37', 'working')
    await w.ship('t3c', handed('owner/router', 'feat/score', 10))
    await w.dispatch.result('owner/router#feat/score', live)
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0]).toMatchObject({ to: 'hc:t37' })
    expect(w.sent[0]!.text).toContain('终端 t3c 里的活全部上线了')
    expect(w.sent[0]!.text).toContain('owner/router PR #10：已上线，线上版本 abc1234')
    expect(w.sent[0]!.text).toContain('`alma lead archive`')
    await w.dispatch.sweep()
    expect(w.sent).toHaveLength(1)
  })

  it('几次提交：全部上线才汇总；会话还在干活先不报，停下后下一分钟报；不是统筹开的不提归档', async () => {
    const w = world()
    w.pane('t3c', 'working'); w.pane('t37')
    noteDispatch({ key: 'terminal:t3c', dispatcher: 't37', agent: 'claude', at: 'x' }, w.handoff)
    await w.ship('t3c', handed('owner/router', 'feat/score', 10))
    await w.ship('t3c', handed('owner/app', 'feat/score', 21))
    await w.dispatch.result('owner/router#feat/score', live)
    w.pane('t3c', 'idle')
    await w.dispatch.sweep()
    expect(w.sent).toEqual([])
    w.pane('t3c', 'working')
    await w.dispatch.result('owner/app#feat/score', live)
    expect(w.sent).toEqual([])
    w.pane('t3c', 'done')
    await w.dispatch.sweep()
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0]!.text).toMatch(/PR #10[\s\S]*PR #21/)
    expect(w.sent[0]!.text).not.toContain('alma lead archive')
  })

  it('最终没成马上说；同一个仓库重新提交上线后照常汇总', async () => {
    const w = world([thread('t3c')])
    w.pane('t3c'); w.pane('t37')
    await w.ship('t3c', landed('owner/app', 'aaa'))
    await w.dispatch.result('owner/app@aaa', { kind: 'failed', detail: '合并了，但发布试了 3 次都没成' })
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0]!.text).toContain('有一次提交没能上线')
    w.state.now += 60_000
    await w.ship('t3c', landed('owner/app', 'bbb'))
    await w.dispatch.result('owner/app@bbb', live)
    expect(w.sent).toHaveLength(2)
    expect(w.sent[1]!.text).toContain('全部上线了')
  })

  it('2 小时还没上线：说一次卡在哪，不重复', async () => {
    const w = world([thread('t3c')])
    w.pane('t3c'); w.pane('t37')
    await w.ship('t3c', handed('owner/app', 'feat/a', 5))
    await w.dispatch.sweep()
    expect(w.sent).toEqual([])
    w.state.now += SHIP_DEADLINE_MS + 1
    await w.dispatch.sweep()
    await w.dispatch.sweep()
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0]!.text).toContain('提交 2 小时了还没上线，现在卡在审查')
    expect(shipmentOf('owner/app#feat/a', w.handoff)).toMatchObject({ state: 'waiting', late: true })
    // 打回修好后再跑一次 ship（改说明）：超时已经说过，不再说。
    await w.ship('t3c', handed('owner/app', 'feat/a', 5))
    await w.dispatch.sweep()
    expect(w.sent).toHaveLength(1)
  })

  it('派活会话停在选择题上先不发，下一分钟再发；它不在了就转告用户', async () => {
    const w = world()
    w.pane('t3c'); w.pane('t37', 'blocked')
    noteDispatch({ key: 'terminal:t3c', dispatcher: 't37', agent: 'claude', at: 'x' }, w.handoff)
    noteDispatch({ key: 'terminal:t3d', dispatcher: 't38', agent: 'claude', at: 'x' }, w.handoff)
    await w.ship('t3c', handed('owner/app', 'feat/a', 5))
    await w.dispatch.result('owner/app#feat/a', live)
    expect(w.sent).toEqual([])
    expect(listNotes(w.handoff)).toHaveLength(1)
    w.pane('t37', 'idle')
    await w.dispatch.sweep()
    expect(w.sent).toHaveLength(1)
    expect(w.sent[0]!.text).toContain('终端 t3c 里的活全部上线了')
    w.pane('t3d')
    await w.ship('t3d', handed('owner/app', 'feat/b', 6))
    await w.dispatch.result('owner/app#feat/b', live)
    expect(w.notices).toHaveLength(1)
    expect(w.notices[0]!.text).toContain('派活的会话 t38 已经不在了')
    expect(listNotes(w.handoff)).toEqual([])
  })

  it('派活会话等着等着被 Alma 休眠了：叫醒它，消息照样交给它，不转告用户', async () => {
    const asleep = new Map([['hc:t37', { agent: 'claude', session: 's-37' }]])
    const woken: string[] = []
    const w: ReturnType<typeof world> = world([thread('t3c')], herdr => waking(herdr, {
      asleep: async () => new Map(asleep),
      wake: async pane => { woken.push(pane); asleep.delete(pane); w.pane('t37') },
    }, { pause: async () => {} }))
    w.pane('t3c'); w.pane('t37', '', null)          // 睡着了：agent 没了、只剩 shell
    await w.ship('t3c', handed('owner/app', 'feat/a', 5))
    await w.dispatch.result('owner/app#feat/a', live)
    expect(woken).toEqual(['hc:t37'])
    expect(w.sent).toEqual([{ to: 'hc:t37', text: expect.stringContaining('终端 t3c 里的活全部上线了') }])
    expect(w.notices).toEqual([])
    expect(listNotes(w.handoff)).toEqual([])
  })

  it('没记过的提交不管', async () => {
    const w = world()
    w.pane('t37')
    await w.dispatch.result('owner/app#feat/unknown', live)
    expect(w.sent).toEqual([])
  })
})

describe('派出去的会话停下了', () => {
  it('hc run 起的子会话按父终端转；herdr 一时问不到父终端先留着，下一分钟再转', async () => {
    const w = world()
    w.pane('t41')
    w.parents.set('hc:t3k', 'hc:t41')
    noteStop({ worker: 't3k', text: '要你定：A 还是 B', at: new Date(T0).toISOString() }, w.handoff)
    w.herdrDown.parent = true
    await w.dispatch.tidy(); await w.dispatch.sweep()
    expect(w.sent).toEqual([])
    expect(listStops(w.handoff)).toHaveLength(1)
    w.herdrDown.parent = false
    await w.dispatch.tidy(); await w.dispatch.sweep()
    expect(w.sent.map(item => item.to)).toEqual(['hc:t41'])
  })

  it('把它最后说的话转给派活方（按终端登记）；没有派活方的不转；统筹的子会话不转，Alma 已经报给了统筹', async () => {
    const w = world([thread('t3x', 'herdr:hc:t3p')])
    w.pane('t3p'); w.pane('t40')
    noteDispatch({ key: 'terminal:t3y', dispatcher: 't40', agent: 'claude', at: 'x' }, w.handoff)
    // 统筹自己也往子会话里发过话：照样不转。
    noteDispatch({ key: 'terminal:t3x', dispatcher: 't3p', agent: 'claude', at: 'x' }, w.handoff)
    noteStop({ worker: 't3x', text: '已开 PR。需要你定：response.failed 要不要改写', at: new Date(T0 - 3000).toISOString() }, w.handoff)
    noteStop({ worker: 't3y', text: '做完了。需要你定：要不要顺手删旧接口', at: new Date(T0 - 2000).toISOString() }, w.handoff)
    noteStop({ worker: 't9', text: '没人派的', at: new Date(T0 - 1000).toISOString() }, w.handoff)
    await w.dispatch.tidy()
    await w.dispatch.sweep()
    expect(w.sent.map(item => item.to)).toEqual(['hc:t40'])
    expect(w.sent[0]!.text).toContain('终端 t3y 的会话停下了，它最后说：\n\n做完了。需要你定：要不要顺手删旧接口')
    expect(w.sent[0]!.text).toContain('`hc send t3y "提交：<你的决定>"`')
    expect(listStops(w.handoff)).toEqual([])
  })
})

describe('统筹做完的子会话到点归档', () => {
  it('统筹标了做完、没在干活：满 30 分钟归档它在 Alma 侧栏的对话；没标做完的不动；执行方重装后接着计时', async () => {
    const w = world([thread('t3a', 'herdr:hc:t37', true), thread('t3b')])
    w.pane('t3a'); w.pane('t3b')
    await w.dispatch.tidy()
    expect(listLingers(w.handoff)).toEqual([{ pane: 'hc:t3a', at: new Date(T0).toISOString() }])
    w.state.now += 20 * MIN
    await w.make().tidy()
    w.state.now += 9 * MIN
    await w.dispatch.tidy()
    expect(w.archived).toEqual([])
    w.state.now += MIN
    await w.make().tidy()
    expect(w.archived).toEqual(['hc:t3a'])
    expect(w.logs.at(-1)).toContain('已归档它在 Alma 侧栏的对话')
    expect(listLingers(w.handoff)).toEqual([])
    w.state.now += 60 * MIN
    await w.dispatch.tidy()
    expect(w.archived).toEqual(['hc:t3a'])
  })

  it('在干活的、停在选择题上的、有提交在等交付的不归；又干活了、统筹取消了做完，重新计时', async () => {
    const w = world([thread('t3a', 'herdr:hc:t37', true), thread('t3b', 'herdr:hc:t37', true), thread('t3c', 'herdr:hc:t37', true)])
    w.pane('t3a', 'working'); w.pane('t3b', 'blocked'); w.pane('t3c'); w.pane('t37')
    await w.ship('t3c', handed('owner/app', 'feat/c', 3))
    await w.dispatch.tidy()
    w.state.now += 60 * MIN
    await w.dispatch.tidy()
    expect(w.archived).toEqual([])
    expect(listLingers(w.handoff)).toEqual([])
    // 交付上线了：从这时起计时。
    await w.dispatch.result('owner/app#feat/c', live)
    w.pane('t3a')
    await w.dispatch.tidy()
    w.state.now += 15 * MIN
    // t3a 又被派了活；统筹把 t3c 的做完取消了（又派给它）。
    w.pane('t3a', 'working')
    w.threads[2]!.archived = false
    await w.dispatch.tidy()
    w.pane('t3a')
    w.threads[2]!.archived = true
    await w.dispatch.tidy()
    w.state.now += 20 * MIN
    await w.dispatch.tidy()
    expect(w.archived, '都重新计时了，还没满 30 分钟').toEqual([])
    w.state.now += 10 * MIN
    await w.dispatch.tidy()
    expect(w.archived.sort()).toEqual(['hc:t3a', 'hc:t3c'])
    expect(w.closed).toEqual([])
  })

  it('agent 已经退出、Alma 归档不了的关掉（连已经结束的终端）；Alma 一时归档不了下一分钟再试；herdr 里已经没了的不管', async () => {
    const w = world([thread('t3a', 'herdr:hc:t37', true), thread('t3b', 'herdr:hc:t37', true), thread('t3c', 'herdr:hc:t37', true)])
    w.pane('t3a'); w.pane('t3b', '', null)
    // t3b 的 shell 也退出了，终端已经结束，对话还挂在侧栏上。
    w.finished.add('hc:t3b')
    await w.dispatch.tidy()
    w.state.now += 30 * MIN
    w.state.alma = 'down'
    await w.dispatch.tidy()
    expect(w.archived).toEqual([])
    expect(w.logs.filter(line => line.includes('没归档成，下一分钟再试'))).toHaveLength(2)
    w.state.alma = 'shell'
    await w.dispatch.tidy()
    expect(w.closed.sort()).toEqual(['hc:t3a', 'hc:t3b'])
    expect(w.logs.at(-1)).toContain('Alma 归档不了，关掉了')
    expect(listLingers(w.handoff)).toEqual([])
  })
})

describe('Alma 归档接口', () => {
  it('POST /api/herdr/archive；agent 已经退出的说归档不了；别的错抛出来', async () => {
    const calls: string[] = []
    let reply: unknown = { chat: { id: 'mx1', reason: 'manual' } }
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(`${init?.method} ${new URL(String(url)).pathname} ${init?.body}`)
      return Response.json(reply)
    }) as typeof fetch
    const archive = almaArchive('http://alma/', send)
    expect(await archive('hc:t3a')).toBe('archived')
    expect(calls).toEqual(['POST /api/herdr/archive {"pane":"hc:t3a"}'])
    // Alma 出错也回 200，错在 body 里。
    reply = { error: { code: 'unsupported_agent', message: "a shell can't be opened again later, so it can't be archived" } }
    expect(await archive('hc:t3b')).toBe('shell')
    reply = { error: { code: 'not_found', message: 'no herdr chat hc:t3c' } }
    await expect(archive('hc:t3c')).rejects.toThrow('no herdr chat hc:t3c')
    await expect(almaArchive('http://alma', (async () => Response.json({ error: { code: 'herdr_unavailable', message: 'herdr is not running' } }, { status: 502 })) as typeof fetch)('hc:t3d')).rejects.toThrow('herdr is not running')
  })
})
