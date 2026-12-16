/** 我们往核心域里加的东西：工单的项目与执行方式、执行信息、带选项的待决定。原型自带的测试在 core-engine.spec.ts，不改。 */
import { describe, expect, it } from 'vitest'
import { Engine, MemoryRepositories, UserError, runningAssignment, ticketStage } from '../../server/core/index.ts'
import type { Assessor, Candidate, Executor, OutboundMessage, Outcome, Policy, Ticket, Trigger } from '../../server/core/index.ts'

const alice = { source: 'chat', id: 'alice' }
function trigger(id: string, overrides: Partial<Trigger> = {}): Trigger {
  return { id, source: 'chat', threads: [{ source: 'chat', id: 't1' }], actor: alice, human: true, at: `2026-11-14T00:00:${id.padStart(2, '0')}Z`,
    text: `message ${id}`, channel: { source: 'chat', thread: 't1', address: { message: id } }, meta: {}, ...overrides }
}
function harness(options: { attentionLapseMs?: number } = {}) {
  const repo = new MemoryRepositories()
  const requests: Candidate[] = []
  const assessor: Assessor = { request: candidate => { requests.push(candidate) } }
  const launches: [string, string][] = []
  const deliveries: string[] = []
  const executor: Executor = {
    start: (ticket, assignment) => { launches.push([ticket.id, assignment.id]) }, deliver: ticket => { deliveries.push(ticket.id) }, stop: () => {},
  }
  const sent: OutboundMessage[] = []
  const policy: Policy = {
    version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }), revalidate: () => true, admitsInferred: () => false,
  }
  let clock = 0
  const engine = new Engine({ repo, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) }, assessor, executor,
    outbox: { send: message => { sent.push(message) }, status: id => sent.some(item => item.id === id) ? 'pending' : undefined, withdraw: () => {} },
    now: () => new Date(Date.UTC(2026, 10, 14, 0, 1, clock++)).toISOString(), ...options })
  /** 接一张单并让它的派工跑起来。 */
  function accepted(outcome: Partial<Extract<Outcome, { kind: 'accept' }>> = {}): Ticket {
    engine.receive(trigger('1')); engine.evaluateDue()
    const candidate = requests.at(-1)!
    const decision = engine.decide('1', { kind: 'accept', title: 'Fix', scope: 'small', reason: 'requested', evalId: candidate.evalId, ...outcome })
    for (const [ticketId, assignmentId] of launches.splice(0)) engine.assignmentStarted(ticketId, assignmentId)
    return repo.tickets.get(decision.ticketId!)!
  }
  return { repo, engine, deliveries, accepted, sent }
}
const refused = (work: () => unknown) => {
  try { work() } catch (error) { if (error instanceof UserError) return error.code; throw error }
  return undefined
}

describe('工单的项目与执行方式', () => {
  it('接单结果带了项目和执行方式，工单就记下来', () => {
    const h = harness()
    expect(h.accepted({ project: 'acme', mode: 'herdr' })).toMatchObject({ project: 'acme', mode: 'herdr' })
  })
  it('没带就不记，不属于任何项目的工单没有 project', () => {
    const ticket = harness().accepted({ mode: 'headless' })
    expect(ticket).not.toHaveProperty('project')
    expect(ticket.mode).toBe('headless')
  })
})

describe('执行信息', () => {
  it('执行方写回主机、会话、分支；之后只补报的字段覆盖，其余保留', () => {
    const h = harness()
    const ticket = h.accepted()
    h.engine.recordExecution(ticket.id, { name: 'fix', directory: '/work/fix', assignment: 'small', host: 'mac', branch: 'ticket/fix' })
    h.engine.recordExecution(ticket.id, { name: 'fix', directory: '/work/fix', assignment: 'small', session: 's-1' })
    expect(h.repo.tickets.get(ticket.id)?.execution).toEqual({ name: 'fix', directory: '/work/fix', assignment: 'small', host: 'mac', branch: 'ticket/fix', session: 's-1' })
  })
  it('执行信息记下是哪个 agent 在做，之后补报别的字段时保留', () => {
    const h = harness()
    const ticket = h.accepted()
    h.engine.recordExecution(ticket.id, { name: 'fix', directory: '/work/fix', assignment: 'small', agent: 'codex' })
    h.engine.recordExecution(ticket.id, { name: 'fix', directory: '/work/fix', assignment: 'small', session: 's-1' })
    expect(h.repo.tickets.get(ticket.id)?.execution).toMatchObject({ agent: 'codex', session: 's-1' })
  })
  it('已结束的工单不再接受执行信息', () => {
    const h = harness()
    const ticket = h.accepted()
    h.engine.stopTicket(ticket.id)
    expect(refused(() => h.engine.recordExecution(ticket.id, { name: 'fix', directory: '/work/fix', assignment: 'small' }))).toBe('ticketEnded')
  })
})

describe('带选项的待决定', () => {
  function asked() {
    const h = harness()
    const ticket = h.accepted()
    const { attention } = h.engine.report(ticket.id, { state: 'blocked', summary: '要改表', question: '改表会锁表，现在做吗', options: ['现在做', ' 晚上做 ', '现在做'] })
    return { ...h, ticket, attention: attention! }
  }
  it('执行方带着选项提问：记下选项、提出方和对应的派工，工单等你回答', () => {
    const { repo, ticket, attention } = asked()
    expect(attention).toMatchObject({ question: '改表会锁表，现在做吗', options: ['现在做', '晚上做'], by: 'executor', assignmentId: runningAssignment(ticket)!.id })
    expect(ticketStage(repo.tickets.get(ticket.id)!)).toEqual({ stage: 'person', action: 'answer' })
  })
  it('选项不足两个，或者有选项没问题，都拒收', () => {
    const h = harness()
    const ticket = h.accepted()
    expect(refused(() => h.engine.report(ticket.id, { state: 'blocked', summary: 's', question: 'q', options: ['只有一个', '只有一个'] }))).toBe('tooFewOptions')
    expect(refused(() => h.engine.report(ticket.id, { state: 'blocked', summary: 's', options: ['a', 'b'] }))).toBe('optionsWithoutQuestion')
    expect(h.repo.tickets.get(ticket.id)).not.toHaveProperty('attention')
  })
  it('回答是选项之一：记下选项、时间和那条消息，消息作为输入送给执行方，工单不再等你', () => {
    const { repo, engine, deliveries, ticket, attention } = asked()
    deliveries.length = 0
    const after = engine.answerAttention(ticket.id, attention.id, '晚上做', trigger('2'))
    expect(after.attention?.answer).toEqual({ option: '晚上做', at: expect.any(String), triggerId: '2' })
    expect(after.inputs).toContainEqual(expect.objectContaining({ kind: 'trigger', triggerId: '2', human: true }))
    expect(after.undelivered).toHaveLength(1)
    expect(deliveries).toEqual([ticket.id])
    expect(ticketStage(after)).toEqual({ stage: 'working' })
    // 这条消息归这张工单，不会再去研判成一件新事。
    expect(repo.threads.get('chat:t1')?.pending).toEqual([])
  })
  it('回答归这张工单：执行方还没读工单就结束了，这句回答也不会被当成新需求再研判', () => {
    const { repo, engine, ticket, attention } = asked()
    engine.answerAttention(ticket.id, attention.id, '晚上做', trigger('2'))
    engine.stopTicket(ticket.id)
    const other = harness()
    const second = other.accepted()
    const again = other.engine.report(second.id, { state: 'blocked', summary: 's', question: 'q', options: ['a', 'b'] }).attention!
    other.engine.answerAttention(second.id, again.id, 'a', trigger('2'))
    other.engine.report(second.id, { state: 'ready', summary: '做完了', question: null })
    for (const h of [{ repo }, other]) expect(h.repo.threads.get('chat:t1')?.pending).toEqual([])
    expect(other.repo.triggers.disposition('2')?.acked).toEqual([second.id])
  })
  it('只认第一次：再答一次被拒收，并说出已选的选项；那条消息不入库', () => {
    const { repo, engine, ticket, attention } = asked()
    engine.answerAttention(ticket.id, attention.id, '晚上做', trigger('2'))
    let error: unknown
    try { engine.answerAttention(ticket.id, attention.id, '现在做', trigger('3')) } catch (caught) { error = caught }
    expect(error).toMatchObject({ code: 'alreadyAnswered', values: { option: '晚上做' } })
    expect(repo.tickets.get(ticket.id)?.attention?.answer?.option).toBe('晚上做')
    expect(repo.triggers.get('3')).toBeUndefined()
  })
  it('必须是给出的选项之一：选项之外的话被拒收，待决定保持未答', () => {
    const { repo, engine, deliveries, ticket, attention } = asked()
    deliveries.length = 0
    expect(refused(() => engine.answerAttention(ticket.id, attention.id, '明天再说', trigger('2')))).toBe('notAnOption')
    expect(repo.tickets.get(ticket.id)?.attention).not.toHaveProperty('answer')
    expect(repo.triggers.get('2')).toBeUndefined()
    expect(deliveries).toEqual([])
  })
  it('编号对不上、不是人写的、不在这张工单的线程上，都拒收', () => {
    const { engine, ticket, attention } = asked()
    expect(refused(() => engine.answerAttention(ticket.id, 'other', '现在做', trigger('2')))).toBe('unknownAttention')
    expect(refused(() => engine.answerAttention(ticket.id, attention.id, '现在做', trigger('2', { human: false })))).toBe('answerNotReached')
    expect(refused(() => engine.answerAttention(ticket.id, attention.id, '现在做', trigger('2', { threads: [{ source: 'chat', id: 't9' }] })))).toBe('answerNotReached')
  })
  it('没有选项的问题不能这样回答，仍然靠你发消息', () => {
    const h = harness()
    const ticket = h.accepted()
    const { attention } = h.engine.report(ticket.id, { state: 'blocked', summary: 's', question: '用哪个库' })
    expect(attention).toEqual({ id: expect.any(String), question: '用哪个库' })
    expect(refused(() => h.engine.answerAttention(ticket.id, attention!.id, '随便', trigger('2')))).toBe('noOptions')
  })
  it('答过的问题原样再问一遍，算一个新的待决定', () => {
    const { engine, ticket, attention } = asked()
    engine.answerAttention(ticket.id, attention.id, '晚上做', trigger('2'))
    const again = engine.report(ticket.id, { state: 'blocked', summary: '晚上了', question: '改表会锁表，现在做吗', options: ['现在做', '晚上做'] }).attention!
    expect(again.id).not.toBe(attention.id)
    expect(again).not.toHaveProperty('answer')
  })
})

describe('待决定的默认选项（懒共识）', () => {
  /** 截止时间设成 5 秒；假时钟每读一次走 1 秒。 */
  function asked(fallback = '晚上做') {
    const h = harness({ attentionLapseMs: 5_000 })
    const ticket = h.accepted()
    const { attention } = h.engine.report(ticket.id, { state: 'blocked', summary: '要改表', question: '改表会锁表，现在做吗', options: ['现在做', '晚上做'], fallback })
    return { ...h, ticket, attention: attention! }
  }
  const later = (h: ReturnType<typeof harness>, seconds: number) => { for (let i = 0; i < seconds; i++) h.repo.tickets.list() && h.engine.lapseAttentions() }
  it('提问带默认选项：记下默认和截止时间；默认不在选项里、没有选项却带默认，都拒收', () => {
    const { attention } = asked(' 晚上做 ')
    expect(attention).toMatchObject({ fallback: '晚上做', at: expect.any(String), lapsesAt: expect.any(String) })
    expect(Date.parse(attention.lapsesAt!) - Date.parse(attention.at!)).toBe(5_000)
    const h = harness()
    const ticket = h.accepted()
    expect(refused(() => h.engine.report(ticket.id, { state: 'blocked', summary: 's', question: 'q', options: ['a', 'b'], fallback: 'c' }))).toBe('fallbackNotAnOption')
    expect(refused(() => h.engine.report(ticket.id, { state: 'blocked', summary: 's', question: 'q', fallback: 'a' }))).toBe('fallbackWithoutOptions')
    expect(h.engine.report(ticket.id, { state: 'blocked', summary: 's', question: 'q', options: ['a', 'b'] }).attention).not.toHaveProperty('fallback')
  })
  it('截止前不动；过了截止没人答：按默认记下，执行方收到一条说明，工单不再等人；之后再答被拒收', () => {
    const h = asked()
    expect(h.engine.lapseAttentions()).toEqual([])
    h.deliveries.length = 0
    later(h, 6)
    const after = h.repo.tickets.get(h.ticket.id)!
    expect(after.attention?.lapsed).toEqual({ option: '晚上做', at: expect.any(String) })
    const told = after.inputs.find(input => input.kind === 'text' && input.text.includes('its default applies: 晚上做'))
    expect(told).toBeDefined()
    expect(after.undelivered).toContain(told!.id)
    expect(h.deliveries).toEqual([h.ticket.id])
    expect(ticketStage(after)).toEqual({ stage: 'working' })
    let error: unknown
    try { h.engine.answerAttention(h.ticket.id, h.attention.id, '现在做', trigger('2')) } catch (caught) { error = caught }
    expect(error).toMatchObject({ code: 'alreadyAnswered', values: { option: '晚上做' } })
    expect(h.engine.lapseAttentions()).toEqual([])
  })
  it('有人先答了就不再按默认；没带默认的问题永远等人', () => {
    const answered = asked()
    answered.engine.answerAttention(answered.ticket.id, answered.attention.id, '现在做', trigger('2'))
    later(answered, 6)
    expect(answered.repo.tickets.get(answered.ticket.id)!.attention).not.toHaveProperty('lapsed')
    const h = harness({ attentionLapseMs: 5_000 })
    const ticket = h.accepted()
    h.engine.report(ticket.id, { state: 'blocked', summary: '要删数据', question: '删掉旧表吗', options: ['删', '不删'] })
    later(h, 10)
    const waiting = h.repo.tickets.get(ticket.id)!
    expect(waiting.attention).not.toHaveProperty('lapsed')
    expect(ticketStage(waiting)).toEqual({ stage: 'person', action: 'answer' })
  })
})

describe('结果只发一次', () => {
  it('带 once 的结果：同一张工单换个说法再发，还是原来那条；不带的照旧按文字区分', () => {
    const h = harness()
    const ticket = h.accepted()
    h.engine.report(ticket.id, { state: 'ready', summary: 'done', question: null })
    const first = h.engine.reply({ purpose: 'result', ticketId: ticket.id, once: true, text: '已完成：Fix' })
    const again = h.engine.reply({ purpose: 'result', ticketId: ticket.id, once: true, text: '**已完成**（Fix）' })
    expect(first).toMatchObject({ reused: false })
    expect(again).toEqual({ id: first.id, status: 'pending', reused: true })
    const plain = h.engine.reply({ purpose: 'result', ticketId: ticket.id, text: '已完成：Fix' })
    const reworded = h.engine.reply({ purpose: 'result', ticketId: ticket.id, text: '**已完成**（Fix）' })
    expect(new Set([first.id, plain.id, reworded.id]).size).toBe(3)
    expect(reworded.reused).toBe(false)
  })
})
