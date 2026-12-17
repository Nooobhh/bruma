/** 数据存盘与重启：同一套流程换成 SQLite 存储，中途反复关掉进程再打开，活不丢、不重复。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runningAssignment } from '../../server/core/index.ts'
import { Dispatch } from '../../server/hub/dispatch.ts'
import { Hub } from '../../server/hub/hub.ts'
import type { Judge } from '../../server/hub/assessor.ts'
import type { Project } from '../../server/hub/projects.ts'
import { SqliteStore } from '../../server/hub/sqlite.ts'
import { MemoryStore } from '../../server/hub/store.ts'
import type { Approval } from '../../shared/approval.ts'

const me = { source: 'alma', id: 'me' }
const projects: Project[] = [
  { name: 'acme', description: 'API 网关', host: 'mac', path: '/p/acme' },
  { name: 'ops', description: '运维脚本', host: 'studio', path: 'C:/ops' },
]
const judge: Judge = async () => ({ work: { value: true, p: 0.97 }, project: { value: 'acme', p: 0.93 }, mode: { value: 'headless', p: 0.9 } })
const said = (id: string, text: string) => ({ id, conversation: 'main', at: '2026-11-14T04:00:00Z', text })

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
/** 一个放在临时目录里的数据库，以及“关掉进程再打开”的动作。 */
function disk() {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-hub-'))
  dirs.push(dir)
  let store: SqliteStore | undefined
  const open = (useJudge: Judge = judge) => {
    store?.close()
    store = new SqliteStore(join(dir, 'hub.db'))
    return new Hub({ owner: me, projects, judge: useJudge, store })
  }
  return { open, close: () => { store?.close(); store = undefined } }
}

describe('SQLite 存储', () => {
  it('事务里出错整笔回滚，嵌套的只回滚自己那一层', () => {
    const store = new SqliteStore(':memory:')
    const trigger = (id: string) => ({ id, source: 's', threads: [{ source: 's', id: 't' }], actor: { source: 's', id: 'a' }, human: true, at: '2026-11-14T00:00:00Z', text: id, meta: {} })
    expect(() => store.repo.atomic(() => { store.repo.triggers.save(trigger('1')); throw new Error('boom') })).toThrow('boom')
    expect(store.repo.triggers.get('1')).toBeUndefined()
    store.repo.atomic(() => {
      store.repo.triggers.save(trigger('2'))
      expect(() => store.repo.atomic(() => { store.repo.triggers.save(trigger('3')); throw new Error('inner') })).toThrow('inner')
    })
    expect(store.repo.triggers.get('2')?.text).toBe('2')
    expect(store.repo.triggers.get('3')).toBeUndefined()
  })
  it('发件箱：同一编号只排一次，撤回只动没发出去的，发过的记下来', () => {
    const { outbox } = new SqliteStore(':memory:')
    const message = (id: string, text: string) => ({ id, text, kind: 'notice' as const, channel: { source: 'alma', thread: 't', address: {} } })
    outbox.send(message('a', '第一版')); outbox.send(message('a', '第二版')); outbox.send(message('b', '另一条'))
    expect(outbox.pending().map(item => item.text)).toEqual(['第一版', '另一条'])
    outbox.markSent('a'); outbox.withdraw('a'); outbox.withdraw('b')
    expect([outbox.status('a'), outbox.status('b')]).toEqual(['sent', undefined])
    expect(outbox.pending()).toEqual([])
  })
  it('飞书上各 PR 的主卡和状态重启后还在，接着往同一个话题里回；同一个 PR 再记是改写', () => {
    const { open, close } = disk()
    const card = { message: 'om_1', project: 'app', title: '加开关', url: 'https://github.com/owner/app/pull/7', status: '交付中：检查', tone: 'info' as const, at: '2026-12-12T10:00:00.000Z' }
    open().prCards.save('owner/app#7', card)
    const hub = open()
    expect([hub.prCards.get('owner/app#7'), hub.prCards.get('owner/app#8')]).toEqual([card, undefined])
    hub.prCards.save('owner/app#7', { ...card, status: '已上线', tone: 'success' })
    expect(open().prCards.get('owner/app#7')).toMatchObject({ message: 'om_1', status: '已上线', tone: 'success' })
    close()
  })
  it('飞书决定重启后还在，按 PR、头提交和原因区分，消费标记持久化且反例可查询', () => {
    const { open, close } = disk()
    const approval = (pr: string, head: string, reason: Approval['reason'] = 'review-limit'): Approval => ({ pr, head, reason, decision: reason === 'evaluator-dispute' ? 'counterexample' : 'approve', testId: reason === 'evaluator-dispute' ? 'case-4' : undefined, rationale: reason === 'evaluator-dispute' ? '错误的前置条件' : undefined, at: '2026-12-12T10:00:00.000Z' })
    const first = open()
    first.approvals.save(approval('owner/app#7', 'h1'))
    first.approvals.save(approval('owner/app#7', 'h1', 'evaluator-dispute'))
    first.approvals.save({ ...approval('owner/app#7', 'h1', 'evaluator-dispute'), testId: 'case-5', decision: 'invalid' })
    first.approvals.save(approval('owner/app#8', 'h8'))
    const hub = open()
    expect(hub.approvals.list()).toHaveLength(4)
    expect(hub.approvals.counterexamples()).toMatchObject([{ testId: 'case-4', rationale: '错误的前置条件' }])
    hub.approvals.consume('owner/app#7', 'h1', 'review-limit')
    expect(open().approvals.list()).toHaveLength(3)
    expect(open().approvals.list({ includeConsumed: true })).toHaveLength(4)
    close()
  })
})

describe('重启不丢活', () => {
  it('每一步之后都关掉进程再打开，一张工单照样从接单走到通知结果', async () => {
    const { open } = disk()
    let hub = open()
    hub.request(said('m1', '把 acme 的依赖升一下'))
    await hub.tick()
    const id = hub.repo.tickets.list()[0]!.id

    // 接了单、还没人来领：重启后这条活还在等。
    hub = open()
    expect(hub.repo.tickets.get(id)).toMatchObject({ project: 'acme', mode: 'headless' })
    expect(hub.outbox.pending().map(message => message.text)).toEqual(['已接单：把 acme 的依赖升一下'])
    const job = hub.dispatch.claim({ id: 'mac-1', host: 'mac' })!
    expect(job.ticketId).toBe(id)
    hub.engine.assignmentStarted(job.ticketId, job.assignmentId)
    hub.engine.report(id, { state: 'blocked', summary: '大版本有破坏性改动', question: '跨大版本升吗', options: ['升', '只升小版本'] })

    // 提了问题、通知还没排进发件箱：重启后补上，而且只排一次。
    hub = open()
    expect(hub.dispatch.claim({ id: 'mac-1', host: 'mac' })).toBeUndefined()
    await hub.tick(); await hub.tick()
    const attention = hub.repo.tickets.get(id)!.attention!
    expect(hub.outbox.pending().filter(message => message.text.startsWith('【acme】**需要你决定'))).toHaveLength(1)

    // 你回答了、执行方还没来收：重启后输入还在等投递。
    hub.answer(attention.id, '只升小版本', said('m2', '只升小版本'))
    hub = open()
    expect(hub.dispatch.takeDeliveries({ id: 'mac-1', host: 'mac' })).toEqual([id])
    const ticket = hub.repo.tickets.get(id)!
    hub.engine.inputsDelivered(id, runningAssignment(ticket)!.id, ticket.undelivered)
    expect(hub.dispatch.takeDeliveries({ id: 'mac-1', host: 'mac' })).toEqual([])

    // 报了“就绪”工单结束、结果还没排进发件箱：重启后补上。
    hub.engine.report(id, { state: 'ready', summary: '小版本全部升完，测试通过', question: null })
    hub = open()
    expect(hub.repo.tickets.get(id)?.ended).toMatchObject({ outcome: 'completed' })
    await hub.tick(); await hub.tick()
    expect(hub.outbox.pending().filter(message => message.text.startsWith('【acme】**已完成')).map(message => message.text))
      .toEqual(['【acme】**已完成**（把 acme 的依赖升一下）\n\n小版本全部升完，测试通过'])
    // 结果按工单只发一次：以后通知换了措辞，重启时把结束的工单再过一遍，也不会多排一条。
    expect(hub.engine.reply({ purpose: 'result', ticketId: id, once: true, text: '换了措辞的结果' }).reused).toBe(true)
    expect(hub.repo.tickets.list()).toHaveLength(1)
  })
  it('研判判到一半进程停了：重启后接着判，只建一张单', async () => {
    const { open } = disk()
    let calls = 0
    const hanging: Judge = () => { calls++; return new Promise(() => {}) }
    let hub = open(hanging)
    hub.request(said('m1', '把 acme 的依赖升一下'))
    void hub.tick()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(calls).toBe(1)
    expect(hub.repo.threads.get('alma:m1')?.evaluating).toBeDefined()

    hub = open()
    await hub.tick()
    expect(hub.repo.decisions.byThread('alma:m1')).toEqual([expect.objectContaining({ kind: 'accept' })])
    expect(hub.repo.tickets.list()).toHaveLength(1)
  })
})

describe('广播与领单', () => {
  async function two() {
    const store = new MemoryStore()
    const answers: (string | null)[] = ['acme', 'ops', null]
    const hub = new Hub({ owner: me, projects, store, judge: async () => ({ work: { value: true, p: 0.97 }, project: { value: answers.shift()!, p: 0.93 }, mode: { value: 'headless', p: 0.9 } }) })
    hub.request(said('m1', '升依赖')); await hub.tick()
    hub.request(said('m2', '查一下告警')); await hub.tick()
    hub.request(said('m3', '整理一份资料')); await hub.tick()
    const [any, ops, router] = hub.repo.tickets.list().map(ticket => ticket.id)
    return { hub, store, router: router!, ops: ops!, any: any! }
  }
  it('执行方只能领该在自己机器上做的活，和不挑机器的活，先接的单先领', async () => {
    const { hub, router, ops, any } = await two()
    expect(hub.dispatch.waiting({ id: 'mac-1', host: 'mac' }).map(job => job.ticketId)).toEqual([router, any])
    expect(hub.dispatch.waiting({ id: 'studio-1', host: 'studio' }).map(job => job.ticketId)).toEqual([ops, any])
  })
  it('一条活只给一个执行方：别人领了就看不到；同一个执行方再问拿回同一条', async () => {
    const { hub, router, any } = await two()
    const mac = { id: 'mac-1', host: 'mac' }, other = { id: 'mac-2', host: 'mac' }
    expect(hub.dispatch.claim(mac)?.ticketId).toBe(router)
    expect(hub.dispatch.claim(mac)?.ticketId).toBe(router)
    expect(hub.dispatch.claim(other)?.ticketId).toBe(any)
    expect(hub.dispatch.claim(other)?.ticketId).toBe(any)
    expect(hub.dispatch.waiting({ id: 'mac-3', host: 'mac' })).toEqual([])
  })
  it('领了一直不开工：过了期限重新放出来给别人领', async () => {
    const { store, hub, router } = await two()
    let now = 0
    const dispatch = new Dispatch(store.repo, ticket => projects.find(item => item.name === ticket.project)?.host, () => now)
    expect(dispatch.claim({ id: 'mac-1', host: 'mac' })?.ticketId).toBe(router)
    now = 119_000
    expect(dispatch.claim({ id: 'mac-2', host: 'mac' })?.ticketId).not.toBe(router)
    now = 121_000
    expect(dispatch.waiting({ id: 'mac-3', host: 'mac' }).map(job => job.ticketId)).toContain(router)
    void hub
  })
  it('开过工的活重试时回原来那台机器', async () => {
    const { hub, any } = await two()
    const job = hub.dispatch.claim({ id: 'studio-1', host: 'studio' })!
    const pick = hub.dispatch.waiting({ id: 'studio-1', host: 'studio' }).find(item => item.ticketId === any)!
    hub.engine.recordExecution(any, { name: 'n', directory: 'd', assignment: 'a', host: 'studio' })
    hub.engine.assignmentStarted(any, pick.assignmentId)
    hub.engine.report(any, { state: 'failed', summary: '网络断了' })
    hub.engine.retryTicket(any)
    expect(hub.dispatch.waiting({ id: 'mac-1', host: 'mac' }).map(item => item.ticketId)).not.toContain(any)
    expect(hub.dispatch.waiting({ id: 'studio-9', host: 'studio' }).map(item => item.ticketId)).toContain(any)
    void job
  })
})
