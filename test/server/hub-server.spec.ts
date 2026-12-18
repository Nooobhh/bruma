/** 常驻进程的接口：起一个真的 HTTP 服务（内存存储、固定判断），像 Alma 和执行方那样只通过接口跟它说话。 */
import { afterEach, describe, expect, it } from 'vitest'
import { fixedJudge, parseHubConfig, type FixedAnswer } from '../../server/hub/config.ts'
import { DEFAULT_MODEL } from '../../server/hub/llm.ts'
import { Hub } from '../../server/hub/hub.ts'
import { startServer, type Running } from '../../server/hub/server.ts'
import { Sender } from '../../server/hub/sender.ts'

const config = parseHubConfig(`
owner: me
projects:
  - { name: acme, description: API 网关, host: mac, path: ~/Project/acme, repo: owner/acme, delivery: true }
judge: { project: acme, mode: herdr }
`)
let running: Running | undefined
afterEach(async () => { await running?.close(); running = undefined })

/** `sender`：中台自己有发送方（notify: alma 或 apprise）时传一个，由它造；不传就是 notify: none。 */
async function serve(sender?: (hub: Hub) => Sender) {
  const hub = new Hub({ owner: config.owner, projects: config.projects, judge: fixedJudge(config.judge as FixedAnswer) })
  const errors: unknown[] = []
  running = await startServer(hub, { port: 0, tickMs: 60_000, onError: error => { errors.push(error) }, ...(sender ? { sender: sender(hub) } : {}) })
  const base = `http://127.0.0.1:${running.port}`
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() as any }
  }
  /** 像执行方那样挂着听广播；`next` 等下一条。 */
  async function listen(query: string) {
    const abort = new AbortController()
    const response = await fetch(`${base}/events?${query}`, { signal: abort.signal })
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const next = async (): Promise<any> => {
      for (;;) {
        const at = buffer.indexOf('\n\n')
        if (at !== -1) {
          const frame = buffer.slice(0, at); buffer = buffer.slice(at + 2)
          if (frame.startsWith('data: ')) return JSON.parse(frame.slice(6))
          continue
        }
        const { value, done } = await reader.read()
        if (done) throw new Error('广播断了')
        buffer += decoder.decode(value, { stream: true })
      }
    }
    return { next, stop: () => { abort.abort() } }
  }
  return { hub, call, listen, errors }
}

describe('常驻进程的接口', () => {
  it('Alma 交需求、执行方听广播领活回报、你回答待决定、Alma 取走通知，一路走完', async () => {
    const { call, listen, errors } = await serve()
    const mac = await listen('worker=mac-1&host=mac')
    const elsewhere = await listen('worker=studio-1&host=studio')

    // Alma 交来一句话：当场知道接没接、开了哪张单。
    const asked = await call('POST', '/requests', { id: 'm1', text: '给 acme 加个按分组限速的开关' })
    expect(asked).toMatchObject({ status: 200, body: { result: 'stored', decision: { kind: 'accept' }, ticket: { project: 'acme', mode: 'herdr', stage: 'working:queued' },
      say: ['已接单：给 acme 加个按分组限速的开关'] } })
    // “已接单”跟着回执带回去了，不留在发件箱里等着另发。
    expect((await call('GET', '/outbox')).body.messages).toEqual([])
    const id: string = asked.body.ticket.id
    expect((await call('POST', '/requests', { id: 'm1', text: '给 acme 加个按分组限速的开关' })).body.result).toBe('duplicate')

    // Mac 上的执行方听到广播，领走，报开工。
    expect(await mac.next()).toMatchObject({ type: 'job', ticketId: id, host: 'mac', project: 'acme', mode: 'herdr' })
    const claimed = await call('POST', '/jobs/claim', { worker: 'mac-1', host: 'mac' })
    expect(claimed.body.job).toMatchObject({ ticketId: id, scope: '给 acme 加个按分组限速的开关', path: expect.stringContaining('/Project/acme'), repo: 'owner/acme' })
    expect((await call('POST', '/jobs/claim', { worker: 'studio-1', host: 'studio' })).body.job).toBeNull()
    const short = id.slice(0, 8)
    const started = await call('POST', `/tickets/${short}/started`, { assignmentId: claimed.body.job.assignmentId, execution: { host: 'mac', session: 'herdr-7', branch: 'ticket/x' } })
    expect(started.body.ticket).toMatchObject({ stage: 'working', execution: { host: 'mac', session: 'herdr-7', branch: 'ticket/x' } })
    expect((await call('POST', '/jobs/claim', { worker: 'mac-1', host: 'mac' })).body.job).toBeNull()

    // 执行方卡住提问；Alma 从发件箱取到要说给你的话。
    const blocked = await call('POST', `/tickets/${short}/report`, { state: 'blocked', summary: '默认值没定', question: '默认开还是关', options: ['默认开', '默认关'] })
    expect(blocked.body.ticket).toMatchObject({ stage: 'person:answer', attention: { question: '默认开还是关', options: ['默认开', '默认关'], answer: null } })
    const attention: string = blocked.body.ticket.attention.id
    const outbox = (await call('GET', '/outbox')).body.messages as { id: string; text: string; kind: string }[]
    expect(outbox.map(message => message.kind)).toEqual(['reply'])
    expect(outbox[0]!.text).toContain(`编号 \`${attention}\``)
    // 有通知等着说，中台喊了一声（Alma 不在中台这台机器上时，由听到的执行方来取）。
    expect(await mac.next()).toEqual({ type: 'notify' })

    // 你的回答：选项之外的拒收，选项之一记下并广播给执行方，再答拒收。
    expect(await call('POST', '/answers', { attention, option: '你看着办' })).toMatchObject({ status: 409, body: { error: { code: 'notAnOption' } } })
    expect((await call('POST', '/answers', { attention, option: '默认关', id: 'm2' })).body.ticket).toMatchObject({ stage: 'working', attention: { answer: '默认关' } })
    expect(await call('POST', '/answers', { attention, option: '默认开' })).toMatchObject({ status: 409, body: { error: { code: 'alreadyAnswered' } } })
    expect(await mac.next()).toMatchObject({ type: 'inputs', ticketId: id })
    expect((await call('POST', `/tickets/${short}/inputs`)).body.inputs).toEqual([expect.objectContaining({ kind: 'trigger', text: '默认关', human: true })])
    expect((await call('POST', `/tickets/${short}/inputs`)).body.inputs).toEqual([])

    // 报就绪：工单结束，结果进发件箱，执行方收到可以收工的广播。
    const done = await call('POST', `/tickets/${short}/report`, { state: 'ready', summary: '开关做好了，默认关', question: null })
    expect(done.body.ticket).toMatchObject({ stage: 'ended', ended: { outcome: 'completed' } })
    expect(await mac.next()).toMatchObject({ type: 'stop', ticketId: id, reason: 'completed' })
    const after = (await call('GET', '/outbox')).body.messages as { id: string; text: string }[]
    expect(after.at(-1)!.text).toBe('【acme】**已完成**（给 acme 加个按分组限速的开关）\n\n开关做好了，默认关')
    await call('POST', `/outbox/${after[0]!.id}/sent`)
    expect((await call('GET', '/outbox')).body.messages).toHaveLength(after.length - 1)
    expect((await call('GET', '/tickets')).body.tickets).toEqual([])
    expect((await call('GET', '/tickets?all')).body.tickets).toHaveLength(1)

    mac.stop(); elsewhere.stop()
    expect(errors).toEqual([])
  })
  it('交需求时当场只带回这条需求自己的话，别的需求的话留在发件箱', async () => {
    const { hub, call } = await serve()
    // 另一条需求没经过接口交进来，它的“已接单”没人当场带走，还排着。
    hub.request({ id: 'other', conversation: 'main', text: '另一件事', at: new Date().toISOString() })
    await hub.tick()
    expect((await call('POST', '/requests', { id: 'm1', text: '给 acme 加个按分组限速的开关' })).body.say).toEqual(['已接单：给 acme 加个按分组限速的开关'])
    expect((await call('GET', '/outbox')).body.messages.map((item: any) => item.text)).toEqual(['已接单：另一件事'])
  })
  it('同一条需求又交了一遍：排着的待决定不当成回执带走，留给发送方主动去说', async () => {
    const { call } = await serve()
    const { ticket } = (await call('POST', '/requests', { id: 'm1', text: '给 acme 加个按分组限速的开关' })).body
    await call('POST', '/jobs/claim', { worker: 'mac-1', host: 'mac' })
    await call('POST', `/tickets/${ticket.id}/started`, {})
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'blocked', summary: '默认值没定', question: '默认开还是关', options: ['默认开', '默认关'] })
    expect((await call('POST', '/requests', { id: 'm1', text: '给 acme 加个按分组限速的开关' })).body).toMatchObject({ result: 'duplicate', say: [] })
    expect((await call('GET', '/outbox')).body.messages).toMatchObject([{ kind: 'reply', text: expect.stringContaining('需要你决定') }])
  })
  it('提问带默认选项：接口收下并在工单上显示默认和截止时间；默认不在选项里拒收', async () => {
    const { call } = await serve()
    const { ticket } = (await call('POST', '/requests', { id: 'm1', text: '给 acme 加个按分组限速的开关' })).body
    await call('POST', '/jobs/claim', { worker: 'mac-1', host: 'mac' })
    await call('POST', `/tickets/${ticket.id}/started`, {})
    expect(await call('POST', `/tickets/${ticket.id}/report`, { state: 'blocked', summary: 's', question: 'q', options: ['默认开', '默认关'], fallback: '随便' }))
      .toMatchObject({ status: 409, body: { error: { code: 'fallbackNotAnOption' } } })
    const asked = await call('POST', `/tickets/${ticket.id}/report`, { state: 'blocked', summary: '默认值没定', question: '默认开还是关', options: ['默认开', '默认关'], fallback: '默认关' })
    expect(asked.body.ticket.attention).toMatchObject({ fallback: '默认关', lapsesAt: expect.any(String), lapsed: false, answer: null })
  })
  it('执行方后连上：之前错过的广播，一连上就补给它', async () => {
    const { call, listen } = await serve()
    const asked = await call('POST', '/requests', { id: 'm1', text: '升一下依赖' })
    const late = await listen('worker=mac-1&host=mac')
    expect(await late.next()).toMatchObject({ type: 'job', ticketId: asked.body.ticket.id })
    late.stop()
  })
  it('报 ready 时摘要里附了项目仓库的 PR：工单跟着这个 PR，不结束，广播叫执行方交付；后连上的执行方也补到；PR 关了工单才结束', async () => {
    const { call, listen, errors } = await serve()
    const mac = await listen('worker=mac-1&host=mac')
    const { body: asked } = await call('POST', '/requests', { id: 'p1', text: '给 acme 加个 /ping' })
    const id = asked.ticket.id
    expect(await mac.next()).toMatchObject({ type: 'job', ticketId: id })
    await call('POST', '/jobs/claim', { worker: 'mac-1', host: 'mac' })
    await call('POST', `/tickets/${id}/started`, { execution: { host: 'mac', session: 'codex:t1', agent: 'codex', directory: '/w/x' } })

    expect(await call('POST', `/tickets/${id}/report`, { state: 'ready', summary: '加好了，https://github.com/owner/acme/pull/12?w=1' }))
      .toMatchObject({ status: 200, body: { ticket: { pr: 'https://github.com/owner/acme/pull/12', ended: null } } })
    expect(await mac.next()).toEqual({ type: 'deliver', ticketId: id, host: 'mac' })
    // 交付看的：PR 和按写代码的 agent 定的审查器（Codex 写的用 high）。
    expect((await call('GET', `/tickets/${id}/delivery`)).body).toEqual({ pr: { repo: 'owner/acme', number: 12, url: 'https://github.com/owner/acme/pull/12' }, reviewer: { effort: 'high' } })
    // 交付到一半执行方断了：重连时补一条交付。
    await call('POST', `/tickets/${id}/report`, { state: 'waiting', summary: '交付中：检查' })
    const again = await listen('worker=mac-1&host=mac')
    expect(await again.next()).toEqual({ type: 'deliver', ticketId: id, host: 'mac' })

    await call('POST', `/tickets/${id}/report`, { state: 'ready', summary: '已合并并上线' })
    expect((await call('POST', `/tickets/${id}/pr-closed`, { outcome: 'merged' })).body.ticket).toMatchObject({ ended: { by: 'executor', outcome: 'merged' }, pr: null })
    expect((await call('POST', `/tickets/${id}/pr-closed`, { outcome: 'merged' })).status).toBe(409)
    mac.stop(); again.stop()
    expect(errors).toEqual([])
  })

  it('项目没有启用自动交付时，ready 附 PR 链接仍结束工单，不建立跟踪或广播交付', async () => {
    const { call, listen } = await serve()
    await call('POST', '/projects', { host: 'mac', projects: [{ name: 'acme', description: 'API 网关', path: '~/Project/acme', repo: 'owner/acme' }] })
    const mac = await listen('worker=mac-1&host=mac')
    const { body: asked } = await call('POST', '/requests', { id: 'plain-pr', text: '给 acme 加个 /ping' })
    const id = asked.ticket.id
    await mac.next()
    await call('POST', '/jobs/claim', { worker: 'mac-1', host: 'mac' })
    await call('POST', `/tickets/${id}/started`, { execution: { host: 'mac', session: 'codex:plain', agent: 'codex', directory: '/w' } })
    const result = await call('POST', `/tickets/${id}/report`, { state: 'ready', summary: '好了 https://github.com/owner/acme/pull/20' })
    expect(result.body.ticket).toMatchObject({ pr: null, ended: { outcome: 'completed' } })
    expect((await call('GET', `/tickets/${id}/delivery`)).body.pr).toBeNull()
    mac.stop()
  })

  it('只认项目自己仓库的 PR，而且只在报 ready 时认；别的仓库的链接照常结束工单', async () => {
    const { call } = await serve()
    const { body: asked } = await call('POST', '/requests', { id: 'p2', text: '给 acme 加个 /ping' })
    const id = asked.ticket.id
    await call('POST', '/jobs/claim', { worker: 'mac-1', host: 'mac' })
    await call('POST', `/tickets/${id}/started`, {})
    await call('POST', `/tickets/${id}/report`, { state: 'progress', summary: '开了 PR https://github.com/owner/acme/pull/12，还在改' })
    expect((await call('GET', `/tickets/${id}`)).body.ticket.follows).toBeUndefined()
    expect((await call('POST', `/tickets/${id}/report`, { state: 'ready', summary: '参考了 https://github.com/other/repo/pull/3，不用改代码' })).body.ticket)
      .toMatchObject({ pr: null, ended: { outcome: 'completed' } })
  })

  it('Alma 自己接手直接做的事：登记成已在做的单，执行方听不到也领不走；报做完就结束，中台不替它通知你，摘要里的 PR 也不跟', async () => {
    const { call, listen, errors } = await serve()
    const mac = await listen('worker=mac-1&host=mac')
    const tracked = await call('POST', '/tracked', { id: 'd1', text: '把 acme 的限速默认值改成 60', project: 'acme' })
    expect(tracked).toMatchObject({ status: 200, body: { ticket: { project: 'acme', stage: 'working', direct: true, title: '把 acme 的限速默认值改成 60' } } })
    const id: string = tracked.body.ticket.id
    const short = id.slice(0, 8)
    // 同一条消息再登记一遍，拿回的是同一张单。
    expect((await call('POST', '/tracked', { id: 'd1', text: '把 acme 的限速默认值改成 60', project: 'acme' })).body.ticket.id).toBe(id)
    // 执行方领不走；它听到的第一条广播是后来交给中台的那件事，直接做的这件没有广播给它。
    expect((await call('POST', '/jobs/claim', { worker: 'mac-1', host: 'mac' })).body.job).toBeNull()
    const asked = await call('POST', '/requests', { id: 'm9', text: '升一下依赖' })
    expect(await mac.next()).toMatchObject({ type: 'job', ticketId: asked.body.ticket.id })
    expect(asked.body.ticket.direct).toBe(false)
    mac.stop()

    // 同步进度；要他拍板的事不经中台转。
    expect((await call('POST', `/tickets/${short}/report`, { state: 'progress', summary: '已交给 herdr 会话' })).body.ticket).toMatchObject({ stage: 'working', report: { state: 'progress' } })
    expect(await call('POST', `/tickets/${short}/report`, { state: 'blocked', summary: '默认值没定', question: '默认开还是关' })).toMatchObject({ status: 400, body: { error: { code: 'badRequest' } } })
    expect((await call('GET', '/tickets')).body.tickets.map((ticket: any) => [ticket.id, ticket.direct])).toEqual(expect.arrayContaining([[id, true], [asked.body.ticket.id, false]]))

    // 报做完：摘要里有项目仓库的 PR 也不跟，工单当场结束；结果它自己会在对话里说，发件箱里没有要另外说的。
    const done = await call('POST', `/tickets/${short}/report`, { state: 'ready', summary: '改好了，https://github.com/owner/acme/pull/7' })
    expect(done.body.ticket).toMatchObject({ stage: 'ended', ended: { outcome: 'completed' }, pr: null })
    expect((await call('GET', '/outbox')).body.messages).toEqual([])

    // 项目名写错时说清楚有哪些；不属于哪个项目的可以不写。
    expect(await call('POST', '/tracked', { text: '整理一下', project: 'nope' })).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining('acme') } } })
    expect((await call('POST', '/tracked', { text: '整理一下上周的会议记录' })).body.ticket).toMatchObject({ project: null, stage: 'working', direct: true })
    expect(errors).toEqual([])
  })
  it('有通知等着说时广播一声，同一条不重复喊；后连上的执行方一连上就补到，说完的不再补', async () => {
    const { call, listen } = await serve()
    const mac = await listen('worker=mac-1&host=mac')
    await call('POST', '/notices', { key: 'k1', text: '**已上线**（一）' })
    expect(await mac.next()).toEqual({ type: 'notify' })
    await call('POST', '/notices', { key: 'k1', text: '**已上线**（一）' })
    await call('POST', '/notices', { key: 'k2', text: '**已上线**（二）' })
    expect(await mac.next()).toEqual({ type: 'notify' })
    // 下一条就是新活：说明重复的那条没有再喊，推进时也不会把喊过的再喊一遍。
    const asked = await call('POST', '/requests', { id: 'm1', text: '升一下依赖' })
    expect(await mac.next()).toMatchObject({ type: 'job', ticketId: asked.body.ticket.id })
    mac.stop()

    const late = await listen('worker=mac-2&host=mac')
    expect(await late.next()).toMatchObject({ type: 'job' })
    expect(await late.next()).toEqual({ type: 'notify' })
    late.stop()
    for (const message of (await call('GET', '/outbox')).body.messages) await call('POST', `/outbox/${encodeURIComponent(message.id)}/sent`)
    await call('POST', '/tickets/' + asked.body.ticket.id.slice(0, 8) + '/stop')
    const later = await listen('worker=mac-3&host=mac')
    await call('POST', '/notices', { key: 'k3', text: '**已上线**（三）' })
    expect(await later.next()).toEqual({ type: 'notify' })
    later.stop()
  })
  it('中台自己有发送方时：通知没发出去也不喊执行方、不给它取，免得两边各发一遍', async () => {
    const { hub, call, listen } = await serve(hub => new Sender(hub.outbox, { async say() { throw new Error('HTTP 502') } }, { log: () => {} }))
    const mac = await listen('worker=mac-1&host=mac')
    await call('POST', '/notices', { key: 'k1', text: '**已上线**（一）' })
    expect(hub.outbox.pending()).toHaveLength(1)
    // 下一条就是新活：说明通知没有喊。
    const asked = await call('POST', '/requests', { id: 'm1', text: '升一下依赖' })
    expect(await mac.next()).toMatchObject({ type: 'job', ticketId: asked.body.ticket.id })
    mac.stop()
    const late = await listen('worker=mac-2&host=mac')
    expect(await late.next()).toMatchObject({ type: 'job' })
    await call('POST', '/notices', { key: 'k2', text: '**已上线**（二）' })
    await call('POST', '/requests', { id: 'm2', text: '再升一个' })
    expect(await late.next()).toMatchObject({ type: 'job', ticketId: expect.not.stringMatching(asked.body.ticket.id) })
    late.stop()
    expect((await call('GET', '/outbox')).body.messages).toEqual([])
  })
  it('执行方要盯的仓库只列登记了 GitHub 仓库的项目；不属于工单的通知经 Alma 主对话发，同一个 key 只排一次', async () => {
    const { call } = await serve()
    expect((await call('GET', '/projects?host=mac')).body.projects).toEqual([{ name: 'acme', repo: 'owner/acme', path: expect.stringContaining('Project/acme'), delivery: true, reviewer: { effort: 'xhigh' } }])
    expect((await call('GET', '/projects?host=studio')).body.projects).toEqual([])
    expect((await call('POST', '/notices', { key: 'owner/acme#3|live', text: '**已上线**（加个开关）' })).body).toEqual({ queued: true })
    expect((await call('POST', '/notices', { key: 'owner/acme#3|live', text: '**已上线**（加个开关）' })).body).toEqual({ queued: false })
    expect((await call('GET', '/outbox')).body.messages).toEqual([expect.objectContaining({ kind: 'reply', channel: expect.objectContaining({ source: 'alma' }), text: '**已上线**（加个开关）' })])
  })
  it('等你放行的通知带着头提交（只认 PR 的）；你在飞书放行的，执行方取走、报用掉了就删', async () => {
    const { call, hub } = await serve()
    const head = 'b'.repeat(40)
    await call('POST', '/notices', { key: 'a', text: '一', pr: 'owner/acme#3', tone: 'failure', approve: head })
    await call('POST', '/notices', { key: 'b', text: '二', approve: head })
    await call('POST', '/notices', { key: 'c', text: '三', pr: 'owner/acme#4', approve: 'a b' })
    expect((await call('GET', '/outbox')).body.messages.map((item: any) => item.approve)).toEqual([head, undefined, undefined])
    hub.approvals.save({ pr: 'owner/acme#3', head, at: '2026-12-12T10:00:00.000Z' })
    expect((await call('GET', '/approvals')).body.approvals).toEqual([{ pr: 'owner/acme#3', head, at: '2026-12-12T10:00:00.000Z' }])
    await call('POST', '/approvals/done', { pr: 'owner/acme#3', head, reason: 'review-limit' })
    expect((await call('GET', '/approvals')).body.approvals).toEqual([])
    expect((await call('GET', '/approvals/all')).body.approvals).toMatchObject([{ pr: 'owner/acme#3', consumedAt: expect.any(String) }])
  })
  it('争议裁决按 decision 明确写入，反例可独立读取，普通放行不产生反例', async () => {
    const { call } = await serve()
    const record = { pr: 'owner/acme#3', head: 'c'.repeat(40), reason: 'evaluator-dispute', decision: 'counterexample', testId: 'case-8', test: 'expect(a).toBe(b)', rationale: '前置条件不成立' }
    await call('POST', '/approvals/decide', record)
    expect((await call('GET', '/approvals')).body.approvals).toMatchObject([record])
    expect((await call('GET', '/counterexamples')).body.counterexamples).toMatchObject([record])
    expect((await call('POST', '/approvals/decide', { ...record, decision: 'approve' })).status).toBe(400)
  })
  it('单次争议请求展开为按 testId 独立消费的审批记录', async () => {
    const { call, hub } = await serve()
    await call('POST', '/approvals/decide', { pr: 'owner/acme#3', head: 'e'.repeat(40), reason: 'evaluator-dispute', decision: 'uphold', evalRef: 'refs/bruma/eval/3', evidence: 'rerun logs', evidenceFiles: { 'evidence.md': 'steps and output' }, tests: [
      { testId: 'case-a', kind: 'acceptance', scenario: 'x', expect: 'y', failure: 'z' }, { testId: 'case-b', kind: 'suspicion', scenario: 'p', expect: 'q', failure: 'r' }] })
    expect(hub.approvals.list().map(item => item.testId)).toEqual(['case-a', 'case-b'])
    expect(hub.approvals.list()[0]).toMatchObject({ evidenceFiles: { 'evidence.md': 'steps and output' } })
    await call('POST', '/approvals/done', { pr: 'owner/acme#3', head: 'e'.repeat(40), reason: 'evaluator-dispute', testId: 'case-a' })
    expect(hub.approvals.list().map(item => item.testId)).toEqual(['case-b'])
  })
  it('归到 PR 的通知带着 PR 和颜色排进发件箱（飞书挂进话题）；认不出的 PR、颜色就当没带', async () => {
    const { call } = await serve()
    await call('POST', '/notices', { key: 'a', text: '一', pr: 'owner/acme#3', tone: 'failure' })
    await call('POST', '/notices', { key: 'b', text: '二', pr: 'acme 3', tone: '紫' })
    const messages = (await call('GET', '/outbox')).body.messages
    expect(messages.map((item: any) => [item.text, item.pr, item.tone])).toEqual([['一', 'owner/acme#3', 'failure'], ['二', undefined, undefined]])
  })
  it('PR 的状态：报进度、随通知带来的都记下来（主卡照它画），不发通知；缺项、认不出的 PR 报错，通知里缺项的照发、不记', async () => {
    const { call, hub } = await serve()
    const changed: string[] = []
    hub.prChanged = pr => { changed.push(`${pr} ${hub.prCards.get(pr)?.status}`) }
    const state = (status: string) => ({ project: 'acme', title: 'feat: add a switch', url: 'https://github.com/owner/acme/pull/3', branch: 'feat/switch', status, summary: '加了个开关' })
    expect((await call('POST', '/prs', { pr: 'owner/acme#3', state: state('交付中：检查') })).body).toEqual({ ok: true })
    expect(hub.prCards.get('owner/acme#3')).toEqual({ ...state('交付中：检查'), tone: 'info', at: expect.any(String) })
    await call('POST', '/notices', { key: 'a', text: '一', pr: 'owner/acme#3', tone: 'warning', state: state('PR 审查没过') })
    expect(hub.prCards.get('owner/acme#3')).toMatchObject({ status: 'PR 审查没过', tone: 'warning' })
    expect((await call('POST', '/prs', { pr: 'owner/acme#3', state: { ...state('x'), url: '' } })).status).toBe(400)
    expect((await call('POST', '/prs', { pr: 'acme 3', state: state('x') })).status).toBe(400)
    await call('POST', '/notices', { key: 'b', text: '二', pr: 'owner/acme#4', tone: 'failure', state: { title: '只有标题' } })
    expect([hub.prCards.get('owner/acme#4'), hub.outbox.pending().length]).toEqual([undefined, 2])
    expect(changed).toEqual(['owner/acme#3 交付中：检查', 'owner/acme#3 PR 审查没过'])
  })
  it('PR 的状态没变不动（主卡上的时间是状态变的那一刻）；没开过主卡的 PR 关掉了不记，开过的记成关掉', async () => {
    let now = '2026-12-12T10:00:00.000Z'
    const hub = new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: fixedJudge({ project: null, mode: 'headless' }), now: () => now })
    const changed: string[] = []
    hub.prChanged = pr => { changed.push(pr) }
    const state = (status: string) => ({ project: 'app', title: 't', url: 'u', status })
    hub.trackPr('o/app#1', state('交付中：检查'), 'info')
    now = '2026-12-12T11:00:00.000Z'
    hub.trackPr('o/app#1', state('交付中：检查'), 'info')
    hub.trackPr('o/app#2', state('已关闭，没合并'), 'muted')
    hub.trackPr('o/app#1', state('已关闭，没合并'), 'muted')
    expect([changed, hub.prCards.get('o/app#2'), hub.prCards.get('o/app#1')]).toEqual([['o/app#1', 'o/app#1'], undefined,
      { ...state('已关闭，没合并'), tone: 'muted', at: '2026-12-12T11:00:00.000Z' }])
  })

  it('开发线：hook 报上来的进度只记账，查得到每条线最近一轮、记忆和当前主线；对得上工单的带上工单；不产生工单和通知', async () => {
    const { call, hub } = await serve()
    const asked = await call('POST', '/requests', { id: 'm1', text: '加个计费接口' })
    const short = asked.body.ticket.short as string
    const waiting = hub.outbox.pending().length
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
    const event = (kind: string, minutesAgo: number, extra: Record<string, unknown> = {}) => ({ id: `${kind}-${minutesAgo}`, kind, at: at(minutesAgo), host: 'mac', agent: 'claude',
      session: 's1', project: 'acme', cwd: '/p/acme', branch: 'feat/billing', ...extra })
    expect((await call('POST', '/sync', { events: [
      event('prompt', 30, { text: '加个计费接口' }), event('stop', 20, { text: '加好了', memory: { 'MEMORY.md': '- 合进 main 就发布' }, roadmap: '0.3.0 — 计费' }),
      event('prompt', 10, { session: 's2', agent: 'codex', branch: `bruma/${short}`, cwd: `/w/${short}`, text: '按工单做' }),
      event('stop', 60 * 24 * 20, { session: 'old', project: 'notes/diary', branch: 'main', cwd: '/p/notes/diary' }),
      { kind: 'stop' },
    ] })).body).toEqual({ accepted: 4, rejected: 1 })

    const listed = (await call('GET', '/lines')).body
    expect(listed.lines).toMatchObject([
      { project: 'acme', branch: `bruma/${short}`, state: 'working', sessions: 1, ticket: { short, title: asked.body.ticket.title },
        latest: { agent: 'codex', session: 's2', cwd: `/w/${short}`, prompt: '按工单做', reply: null } },
      { project: 'acme', branch: 'feat/billing', state: 'idle', sessions: 1, ticket: null, latest: { agent: 'claude', session: 's1', prompt: '加个计费接口', reply: '加好了' } },
    ])
    expect(Date.parse(listed.received.mac)).toBeGreaterThan(Date.now() - 60_000)
    expect((await call('GET', '/lines?all')).body.lines.map((line: any) => line.project)).toEqual(['acme', 'acme', 'notes/diary'])

    const detail = (await call('GET', '/lines/acme')).body
    expect(detail).toMatchObject({ project: 'acme', notes: [{ memory: { 'MEMORY.md': '- 合进 main 就发布' }, roadmap: '0.3.0 — 计费' }] })
    expect(detail.lines[1].sessions[0].turns).toMatchObject([{ prompt: '加个计费接口', reply: '加好了' }])
    expect((await call('GET', `/lines/${encodeURIComponent('notes/diary')}?all`)).body.lines).toHaveLength(1)
    expect((await call('GET', '/lines/diary?all')).body.project).toBe('notes/diary')
    expect(await call('GET', '/lines/nowhere')).toMatchObject({ status: 404 })
    expect(await call('POST', '/sync', {})).toMatchObject({ status: 400 })
    // Alma 定时拉的汇总：拉一次记一次位置，--peek 不记。
    expect((await call('POST', '/digest', { peek: true })).body.text).toContain('- acme · feat/billing：停着')
    expect((await call('POST', '/digest')).body.text).toContain('- acme · feat/billing：停着')
    expect((await call('POST', '/digest')).body.text).toContain('没有新的开发动静')
    // 只记账：工单还是原来那一张，也没有多出要说的通知。
    expect(hub.repo.tickets.list()).toHaveLength(1)
    expect(hub.outbox.pending()).toHaveLength(waiting)
  })

  it('请求有问题时说清楚是什么问题，不算中台出错', async () => {
    const { call, errors } = await serve()
    expect(await call('POST', '/requests', {})).toMatchObject({ status: 400, body: { error: { code: 'badRequest', message: '缺少 text' } } })
    expect(await call('POST', '/requests', '{不是 JSON')).toMatchObject({ status: 400 })
    expect(await call('GET', '/tickets/abcdef123')).toMatchObject({ status: 404 })
    expect(await call('POST', '/answers', { attention: 'deadbeef', option: 'a' })).toMatchObject({ status: 404, body: { error: { code: 'unknownAttention' } } })
    expect(await call('GET', '/nowhere')).toMatchObject({ status: 404 })
    const asked = await call('POST', '/requests', { id: 'm1', text: '升一下依赖' })
    expect(await call('POST', `/tickets/${asked.body.ticket.id}/report`, { state: 'done', summary: 's' })).toMatchObject({ status: 400 })
    expect(await call('POST', `/tickets/${asked.body.ticket.id}/inputs`)).toMatchObject({ status: 409 })
    expect(errors).toEqual([])
  })
})

describe('配置文件', () => {
  it('告警来源表写在 alerts 里：不写就不收告警，写错报“配置有误”', () => {
    expect(parseHubConfig('owner: me').alerts).toEqual({})
    expect(parseHubConfig('owner: me\nalerts:\n  ci:\n    name: 构建\n    tickets: { failed: app }\n').alerts).toEqual({ ci: { name: '构建', tickets: { failed: 'app' } } })
    expect(() => parseHubConfig('owner: me\nalerts:\n  ci: { tickets: {} }\n')).toThrow('配置有误：alerts 的 ci 要写 name')
  })
  it('wait 是待决定等你的分钟数：不写是 180，写错了指出来', () => {
    expect(parseHubConfig('owner: me').wait).toBe(180)
    expect(parseHubConfig('owner: me\nwait: 5').wait).toBe(5)
    expect(() => parseHubConfig('owner: me\nwait: 0')).toThrow('wait 是待决定等你的分钟数')
    expect(() => parseHubConfig('owner: me\nwait: 三小时')).toThrow('wait 是待决定等你的分钟数')
  })
  it('写错的地方直接指出来', () => {
    expect(() => parseHubConfig('projects: []')).toThrow('owner 要写成一段文字')
    expect(() => parseHubConfig('owner: me\nprojects:\n  - { name: a, description: d, host: mac }')).toThrow('projects 第 1 项的 path')
    expect(() => parseHubConfig('owner: me\nprojects:\n  - { name: a, description: d, host: mac, path: /a }\n  - { name: a, description: d, host: mac, path: /b }')).toThrow('项目 a 登记了两次')
    expect(() => parseHubConfig('owner: me\njudge: { project: nowhere, mode: herdr }')).toThrow('不在项目登记表里')
    expect(() => parseHubConfig('owner: me\njudge: guess')).toThrow('judge 要么不写')
    expect(() => parseHubConfig('owner: me\njudge: { model: "" }')).toThrow('judge 的 model')
    expect(() => parseHubConfig('owner: me\nport: 70000')).toThrow('port 要是')
  })
  it('不写的用默认值：Jev 初筛后交给默认的大模型，端口 4517，数据库在家目录下', () => {
    expect(parseHubConfig('owner: me')).toMatchObject({ owner: { source: 'alma', id: 'me' }, projects: [], port: 4517, judge: { model: DEFAULT_MODEL }, notify: 'none', db: expect.stringMatching(/\.local\/share\/bruma\/hub\.db$/) })
    expect(parseHubConfig('owner: me\njudge: jev').judge).toEqual({ model: DEFAULT_MODEL })
    expect(parseHubConfig('owner: me\njudge: { model: gpt-6.1-sol }').judge).toEqual({ model: 'gpt-6.1-sol' })
    expect(parseHubConfig('owner: me\nnotify: alma').notify).toBe('alma')
    expect(parseHubConfig('owner: me\nnotify: apprise').notify).toBe('apprise')
    expect(() => parseHubConfig('owner: me\nnotify: sms')).toThrow('notify 只能写 alma、apprise 或 none')
  })
})
