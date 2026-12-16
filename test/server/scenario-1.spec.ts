/**
 * 场景 1：手机提需求到上线，按 docs/specs/scenario-walkthrough.md（本机开发文档）的顺序走一遍。
 * 全部在进程内：判断器给固定答案，执行方是假的，“合并”由测试直接告诉核心域。不联网，不落盘。
 */
import { describe, expect, it } from 'vitest'
import { runningAssignment, ticketStage } from '../../server/core/index.ts'
import { Hub } from '../../server/hub/hub.ts'
import type { Judge } from '../../server/hub/assessor.ts'
import type { Announcement } from '../../server/hub/dispatch.ts'
import type { Project } from '../../server/hub/projects.ts'

const me = { source: 'alma', id: 'me' }
const projects: Project[] = [
  { name: 'acme', description: 'API 网关', host: 'mac', path: '/Users/me/Project/acme', repo: 'owner/acme' },
  { name: 'fork-api', description: 'acme 使用的 ForkAPI 分叉', host: 'mac', path: '/Users/me/Project/fork-api' },
]
const judge: Judge = async () => ({ work: { value: true, p: 0.97 }, project: { value: 'acme', p: 0.93 }, mode: { value: 'herdr', p: 0.9 } })

/** 假的执行方：像 Mac 上的接单程序那样来领活、收输入，但不真的开会话。 */
function worker(hub: Hub) {
  return {
    claim() {
      const job = hub.dispatch.claim()!
      const ticket = hub.repo.tickets.get(job.ticketId)!
      const project = projects.find(item => item.name === ticket.project)!
      hub.engine.recordExecution(ticket.id, { name: ticket.id.slice(0, 8), directory: `${project.path}/.worktrees/${ticket.id.slice(0, 8)}`,
        assignment: ticket.mandate.scope, host: project.host, session: 'herdr-42', branch: `ticket/${ticket.id.slice(0, 8)}` })
      hub.engine.assignmentStarted(job.ticketId, job.assignmentId)
      return job
    },
    /** 收下等着的输入，返回对应的原话。 */
    take(): string[] {
      return hub.dispatch.takeDeliveries().flatMap(ticketId => {
        const ticket = hub.repo.tickets.get(ticketId)!
        const ids = [...ticket.undelivered]
        hub.engine.inputsDelivered(ticketId, runningAssignment(ticket)!.id, ids)
        hub.engine.inputsRead(ticketId, ids)
        return ticket.inputs.flatMap(input => ids.includes(input.id) && input.kind === 'trigger' ? [hub.repo.triggers.get(input.triggerId)!.text] : [])
      })
    },
  }
}

describe('场景 1：手机提需求到上线', () => {
  it('从一句话走到 PR 合并、通知结果，中间问你一次', async () => {
    let clock = 0
    const hub = new Hub({ owner: me, projects, judge, now: () => new Date(Date.UTC(2026, 10, 14, 2, 0, clock++)).toISOString() })
    const mac = worker(hub)
    const texts = () => hub.outbox.pending().map(message => message.text)
    /** 执行方听到的广播。 */
    const heard: Announcement[] = []
    hub.dispatch.subscribe(announcement => { heard.push(announcement) })

    // 1-2 你对 Alma 说一句话：成为一个事件，落在自己的新线程上；同一条消息重发不会记两次。
    const said = { id: 'm1', conversation: 'main', at: '2026-11-14T02:00:00Z', text: '给 acme 加个按分组限速的开关' }
    expect(hub.request(said)).toBe('stored')
    expect(hub.request(said)).toBe('duplicate')
    expect(hub.repo.threads.get('alma:m1')?.pending).toEqual(['alma:m1'])

    // 3 研判：你本人提的算明确请求；判断器的概率记进决定的审计栏。
    await hub.tick()
    const [decision] = hub.repo.decisions.byThread('alma:m1')
    expect(decision).toMatchObject({ kind: 'accept', strength: 'explicit', audit: { judgement: { project: { value: 'acme', p: 0.93 } } } })

    // 4 建单：工单带项目和执行方式，有授权，订阅起源线程，第一条派工待启动，回执进了发件箱。
    const id = decision!.ticketId!
    const ticket = () => hub.repo.tickets.get(id)!
    expect(ticket()).toMatchObject({ title: said.text, project: 'acme', mode: 'herdr',
      mandate: { strength: 'explicit', actor: me, scope: said.text }, assignments: [{ state: 'pending' }] })
    expect(hub.repo.threads.get('alma:m1')?.subscriptions).toEqual([id])
    expect(hub.outbox.pending()).toEqual([expect.objectContaining({ kind: 'acknowledgement', text: `已接单：${said.text}`,
      channel: { source: 'alma', thread: 'm1', address: { conversation: 'main' } } })])
    expect(ticketStage(ticket())).toEqual({ stage: 'working', action: 'queued' })
    // 有活了：广播一声，带上该去哪台机器做。
    expect(heard).toEqual([{ type: 'job', ticketId: id, assignmentId: ticket().assignments[0]!.id, title: said.text, project: 'acme', mode: 'herdr', host: 'mac' }])

    // 5 Mac 上的接单程序来领：主机、会话、分支写回工单，派工开始执行。
    mac.claim()
    expect(ticket().execution).toMatchObject({ host: 'mac', session: 'herdr-42', branch: `ticket/${id.slice(0, 8)}` })
    expect(ticket().assignments[0]?.state).toBe('running')
    hub.engine.report(id, { state: 'progress', summary: '在看限速中间件' })

    // 做到一半要你拍板：待决定带选项，通知进发件箱；重复推进不会再发一遍。
    hub.engine.report(id, { state: 'blocked', summary: '默认值没定', question: '新开关默认开还是关', options: ['默认开', '默认关'] })
    await hub.tick(); await hub.tick()
    const attention = ticket().attention!
    const short = attention.id.slice(0, 8)
    expect(texts().filter(text => text.startsWith('【acme】**需要你决定'))).toEqual([[`【acme】**需要你决定**（${said.text}）`, '新开关默认开还是关', '- 默认开\n- 默认关', `编号 \`${short}\``,
      `<!-- 给 Alma：这是 bruma 中台的待决定，不是你的例行任务。他回复其中一个选项时，运行 bruma answer ${short} "<选项原文>"，把命令的结果告诉他；不要转给别的任务。 -->`].join('\n\n')])
    expect(ticketStage(ticket())).toEqual({ stage: 'person', action: 'answer' })

    // 你回答：选项之外的话不算；选项之一算数，并送回原会话；再答一次被拒收。
    // 回答时用通知里的短编号就行。
    expect(() => hub.answer(attention.id.slice(0, 8), '你看着办', { id: 'm2', conversation: 'main', at: '2026-11-14T02:10:00Z', text: '你看着办' })).toThrow(/must be one of/)
    hub.answer(attention.id.slice(0, 8), '默认关', { id: 'm3', conversation: 'main', at: '2026-11-14T02:11:00Z', text: '默认关' })
    expect(() => hub.answer(attention.id, '默认开', { id: 'm4', conversation: 'main', at: '2026-11-14T02:12:00Z', text: '默认开' })).toThrow(/already answered: 默认关/)
    expect(ticket().attention?.answer).toMatchObject({ option: '默认关', triggerId: 'alma:m3' })
    expect(mac.take()).toEqual(['默认关'])
    await hub.tick()
    // 回答没有被当成一件新事去研判。
    expect(hub.repo.tickets.list()).toHaveLength(1)
    expect(hub.repo.decisions.byThread('alma:m1')).toHaveLength(1)

    // 6 提了 PR：工单跟随这个 PR 线程；报“就绪”不结束工单。
    const pr = { source: 'github', id: 'owner/acme#12' }
    hub.engine.bindThread(id, pr, true)
    hub.engine.report(id, { state: 'ready', summary: 'PR #12：按分组限速的开关，默认关', question: null })
    await hub.tick()
    expect(ticket()).not.toHaveProperty('ended')
    expect(ticketStage(ticket())).toEqual({ stage: 'person', action: 'review' })

    // 7 PR 线程上的检查结果作为输入送到原会话，不重新研判。
    hub.engine.receive({ id: 'gh:check-1', source: 'github', threads: [pr], actor: { source: 'github', id: 'ci' }, human: false,
      at: '2026-11-14T02:20:00Z', text: '检查通过', meta: {} })
    expect(mac.take()).toEqual(['检查通过'])
    hub.engine.report(id, { state: 'ready', summary: 'PR #12：按分组限速的开关，默认关' })

    // 8-9 PR 合并：工单结束，结果通知进发件箱，回到你提需求的那段对话。
    hub.engine.threadClosed(pr, 'merged', '2026-11-14T02:30:00Z')
    await hub.tick(); await hub.tick()
    expect(ticket().ended).toMatchObject({ by: 'executor', outcome: 'merged' })
    expect(ticketStage(ticket())).toEqual({ stage: 'ended' })
    const results = hub.outbox.pending().filter(message => message.text.startsWith('【acme #12】**已完成'))
    expect(results).toEqual([expect.objectContaining({ kind: 'reply', ticketId: id, text: `【acme #12】**已完成，PR 已合并**（${said.text}）\n\nPR #12：按分组限速的开关，默认关`,
      channel: { source: 'alma', thread: 'm1', address: { conversation: 'main' } } })])
    // 广播的先后：有活、你的回答到了、检查结果到了、工单结束可以收工。
    expect(heard.map(item => item.type)).toEqual(['job', 'inputs', 'inputs', 'stop'])
    expect(heard.at(-1)).toMatchObject({ type: 'stop', ticketId: id, reason: 'merged', host: 'mac' })
  })
})
