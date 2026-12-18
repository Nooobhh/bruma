/**
 * 常驻进程对外的接口：只听本机的 HTTP，收发都是 JSON。Alma 那头交需求和回答、取要发的通知；
 * 执行方那头听广播、领活、回报。账本只有这个进程在动。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { UserError, key, latestAssignment, latestReport, runningAssignment, ticketStage } from '../core/index.ts'
import type { Execution, OutboundMessage, Ticket, TicketInput, WorkerReport } from '../core/index.ts'
import { Dispatch, type Announcement, type Worker } from './dispatch.ts'
import { SHORT, byPrefix, type Hub } from './hub.ts'
import { proactive, type Sender } from './sender.ts'
import { parseAgent } from '../../shared/agents.ts'
import { DEFAULT_RULES, chooseAgent, type AgentRules } from './agents.ts'
import { awaitsDelivery, findPr, openPr, prThread } from './github.ts'
import { ALMA } from './alma.ts'
import type { Line } from './lines.ts'
import type { HubMessage } from './notice.ts'
import type { Approval, ApprovalDecision, ApprovalReason, ApprovalRequest } from './store.ts'
import { TONES, type PrState, type Tone } from '../../shared/notice.ts'

/** 调用方的请求本身有问题：缺字段、格式不对、找不到东西。 */
export class RequestError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
/** 查开发线默认只看最近这么久有动静的；`?all` 看全部。 */
const RECENT_LINES_MS = 14 * 24 * 3600_000
const REPORT_STATES = ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']
type Body = Record<string, unknown>
const str = (body: Body, name: string, fallback?: string): string => {
  const value = body[name] ?? fallback
  if (typeof value !== 'string' || !value.trim()) throw new RequestError(400, `缺少 ${name}`)
  return value
}
const optional = (body: Body, name: string): string | undefined => {
  const value = body[name]
  if (value !== undefined && typeof value !== 'string') throw new RequestError(400, `${name} 要是文字`)
  return value
}
/** PR 的编号：`owner/repo#编号`。 */
const PR_ID = /^[\w.-]+\/[\w.-]+#\d+$/
/** PR 主卡要的状态（`/prs` 和 PR 通知里的 `state`）：项目、标题、链接、到哪一步了都要有，缺了就当没带。 */
const prState = (value: unknown): PrState | undefined => {
  if (!value || typeof value !== 'object') return undefined
  const text = (name: string) => { const item = (value as Body)[name]; return typeof item === 'string' && item.trim() ? item : undefined }
  const project = text('project'), title = text('title'), url = text('url'), status = text('status'), branch = text('branch'), summary = text('summary')
  if (!project || !title || !url || !status) return undefined
  return { project, title, url, status, ...(branch ? { branch } : {}), ...(summary ? { summary } : {}) }
}
const toneOf = (value: string | undefined): Tone | undefined => TONES.find(tone => tone === value)
const APPROVAL_REASONS: ApprovalReason[] = ['review-limit', 'evaluator-dispute', 'high-risk']
const APPROVAL_DECISIONS: ApprovalDecision[] = ['approve', 'invalid', 'counterexample', 'uphold', 'confirm']
const approvalReason = (value: unknown): ApprovalReason | undefined => APPROVAL_REASONS.find(reason => reason === value)
function approvalRequest(value: unknown): ApprovalRequest | undefined {
  if (!value || typeof value !== 'object') return undefined
  const item = value as Body, reason = approvalReason(item.reason)
  if (!reason) return undefined
  const text = (key: string) => typeof item[key] === 'string' && (item[key] as string).trim() ? item[key] as string : undefined
  const tests = Array.isArray(item.tests) ? item.tests.filter(test => test && typeof test === 'object').map(test => test as Body)
    .filter(test => ['testId', 'kind', 'scenario', 'expect', 'failure'].every(key => typeof test[key] === 'string'))
    .map(test => ({ testId: test.testId as string, kind: test.kind as string, scenario: test.scenario as string, expect: test.expect as string, failure: test.failure as string })) : undefined
  const evidenceFiles = item.evidenceFiles && typeof item.evidenceFiles === 'object' && !Array.isArray(item.evidenceFiles) ? item.evidenceFiles as Record<string, string> : undefined
  return { reason, ...(text('evalRef') ? { evalRef: text('evalRef') } : {}), ...(tests?.length ? { tests } : {}), ...(text('testId') ? { testId: text('testId') } : {}), ...(text('test') ? { test: text('test') } : {}), ...(text('evidence') ? { evidence: text('evidence') } : {}), ...(evidenceFiles ? { evidenceFiles } : {}) }
}
function decisionBody(body: Body): Approval[] {
  const reason = approvalReason(body.reason), decision = APPROVAL_DECISIONS.find(item => item === body.decision)
  if (!reason || !decision) throw new RequestError(400, 'reason 或 decision 不认识')
  if (reason === 'review-limit' && decision !== 'approve' || reason === 'evaluator-dispute' && !['invalid', 'counterexample', 'uphold'].includes(decision) || reason === 'high-risk' && decision !== 'confirm') {
    throw new RequestError(400, 'decision 和 reason 不匹配')
  }
  const common = { pr: str(body, 'pr'), head: str(body, 'head'), reason, decision, at: optional(body, 'at') ?? new Date().toISOString() }
  const text = (field: string) => typeof body[field] === 'string' && (body[field] as string).trim() ? body[field] as string : undefined
  const rationale = text('rationale'), evidence = text('evidence')
  const evidenceFiles = body.evidenceFiles && typeof body.evidenceFiles === 'object' && !Array.isArray(body.evidenceFiles) ? body.evidenceFiles as Record<string, string> : undefined
  const tests = Array.isArray(body.tests) ? body.tests.filter(test => test && typeof test === 'object').map(test => test as Body) : []
  if (reason === 'evaluator-dispute' && tests.length) return tests.filter(test => ['testId', 'kind', 'scenario', 'expect', 'failure'].every(key => typeof test[key] === 'string')).map(test => ({ ...common, ...(text('evalRef') ? { evalRef: text('evalRef') } : {}), testId: test.testId as string, kind: test.kind as string, scenario: test.scenario as string, expect: test.expect as string, failure: test.failure as string, ...(evidence ? { evidence } : {}), ...(evidenceFiles ? { evidenceFiles } : {}), ...(rationale ? { rationale } : {}) }))
  return [{ ...common, ...(text('evalRef') ? { evalRef: text('evalRef') } : {}), ...(text('testId') ? { testId: text('testId') } : {}), ...(text('test') ? { test: text('test') } : {}), ...(evidence ? { evidence } : {}), ...(evidenceFiles ? { evidenceFiles } : {}), ...(rationale ? { rationale } : {}) }]
}

/** 工单给人看的概况。 */
export function summary(ticket: Ticket) {
  const stage = ticketStage(ticket)
  return {
    id: ticket.id, short: ticket.id.slice(0, SHORT), title: ticket.title, project: ticket.project ?? null, mode: ticket.mode ?? null,
    stage: 'action' in stage && stage.action ? `${stage.stage}:${stage.action}` : stage.stage,
    report: latestReport(ticket) ?? null, execution: ticket.execution ?? null, ended: ticket.ended ?? null, pr: openPr(ticket)?.url ?? null,
    attention: ticket.attention ? { id: ticket.attention.id.slice(0, SHORT), question: ticket.attention.question, options: ticket.attention.options ?? null,
      answer: ticket.attention.answer?.option ?? ticket.attention.lapsed?.option ?? null, fallback: ticket.attention.fallback ?? null,
      lapsesAt: ticket.attention.lapsesAt ?? null, lapsed: !!ticket.attention.lapsed } : null,
    createdAt: ticket.createdAt,
  }
}

export interface Running { port: number; close(): Promise<void> }

/** 线上的版本：中台自己的和连着的各个执行方的。自己交付自己时（bruma 的发布）靠它核对两边都换上了这次合并。 */
export interface Health { ok: true; version?: string; executors: { worker: string; host?: string; version?: string }[] }
/** 中台和连着的执行方都是同一个版本时，它就是线上版本；有一边还没换上（或执行方没连上）就说不出。 */
export function released(health: Health): string | undefined {
  const { version, executors } = health
  return version && executors.length && executors.every(item => item.version === version) ? version : undefined
}

export function startServer(hub: Hub, options: { port: number; host?: string; tickMs?: number; pullMs?: number; onError?: (error: unknown) => void; sender?: Sender; agents?: AgentRules; version?: () => string | undefined }): Promise<Running> {
  const report = options.onError ?? (error => { console.error(error) })
  // 推进一步的动作排成一队，一次只跑一个。发通知要等 Alma，可能很久，所以不排在这一队里，自己另跑。
  let queue: Promise<void> = Promise.resolve()
  const kick = () => (queue = queue.then(() => hub.tick()).then(() => { callNotifier(); void options.sender?.pump() }).catch(report))
  const timer = setInterval(kick, options.tickMs ?? 2000)
  // 拉告警要等收件服务回话，不排进上面那一队；上一次还没回来就不再起一次。
  let pulling = false
  const puller = setInterval(() => {
    if (pulling) return
    pulling = true
    void hub.pull().catch(report).finally(() => { pulling = false })
  }, options.pullMs ?? 60_000)
  const streams = new Map<ServerResponse, Health['executors'][number]>()
  /** 工单概况，带上是不是 Alma 直接做的。 */
  const view = (item: Ticket) => ({ ...summary(item), direct: hub.direct(item) })
  // 有新的通知等着说时喊一声，让负责说的执行方来取；喊过的不重复喊，漏听的连上时会补（见 /events）。
  // 中台自己有发送方（notify: alma 或 apprise）时不喊、也不给，免得取通知的那方再发一遍。
  const called = new Set<string>()
  const ours = (item: OutboundMessage) => proactive(item) && !options.sender
  const callNotifier = () => {
    const fresh = hub.outbox.pending().filter(item => ours(item) && !called.has(item.id))
    for (const item of fresh) called.add(item.id)
    if (fresh.length) hub.dispatch.notify()
  }

  /** 编号可以只写开头几位，对上唯一一张才算。 */
  const ticket = (id: string): Ticket => {
    const found = hub.repo.tickets.get(id) ?? byPrefix(hub.repo.tickets.list(), item => item.id, id)
    if (!found) throw new RequestError(404, `没有编号是 ${id} 的工单，或者这几位对上了不止一张`)
    return found
  }
  const worker = (source: Body | URLSearchParams): Worker => {
    const read = (name: string) => source instanceof URLSearchParams ? source.get(name) ?? undefined : optional(source, name)
    const host = read('host')
    return { id: read('worker') ?? 'anyone', ...(host ? { host } : {}) }
  }
  const render = (input: TicketInput) => {
    if (input.kind !== 'trigger') return { id: input.id, kind: input.kind, ...('text' in input ? { text: input.text } : {}) }
    const trigger = hub.repo.triggers.get(input.triggerId)
    return { id: input.id, kind: input.kind, text: trigger?.text ?? '', from: trigger?.actor.id, human: !!input.human, ...(input.note ? { note: input.note } : {}) }
  }

  /** 中台派的活在分支 bruma/<工单前 8 位> 上做：开发线对得上工单的带上。 */
  const lineTicket = (branch: string) => {
    const short = /^bruma\/([0-9a-f]{8})$/.exec(branch)?.[1]
    const found = short ? byPrefix(hub.repo.tickets.list(), item => item.id, short) : undefined
    return found ? { short: found.id.slice(0, SHORT), title: found.title } : null
  }
  /** 一条开发线的概况：最近那个会话、最近一轮说了什么。 */
  const lineView = (line: Line) => {
    const latest = line.sessions[0]!
    // 最近一句你说的话，和它之后的回复；中间夹着的系统通知那几轮没有你的话，跳过。
    const turn = latest.turns.findLast(item => item.prompt) ?? latest.turns.at(-1)
    return { project: line.project, branch: line.branch, host: line.host, state: line.state, lastAt: line.lastAt, sessions: line.sessions.length, ticket: lineTicket(line.branch),
      latest: { agent: latest.agent, session: latest.session, cwd: latest.cwd, state: latest.state, prompt: turn?.prompt ?? null, reply: turn?.reply ?? null } }
  }

  async function route(method: string, path: string[], query: URLSearchParams, body: Body, response: ServerResponse): Promise<unknown> {
    const [head, id, action] = path
    if (method === 'GET' && head === 'health') {
      const version = options.version?.()
      const health: Health = { ok: true, ...(version ? { version } : {}), executors: [...streams.values()] }
      return health
    }

    // Alma 那头
    if (method === 'POST' && head === 'requests') {
      const title = optional(body, 'title')
      const message = { id: optional(body, 'id') ?? randomUUID(), conversation: str(body, 'conversation', 'main'), text: str(body, 'text'),
        at: optional(body, 'at') ?? new Date().toISOString(), ...(title ? { title } : {}) }
      const result = hub.request(message)
      await kick()
      const decision = hub.repo.decisions.byThread(`alma:${message.id}`).at(-1)
      const made = decision?.ticketId ? hub.repo.tickets.get(decision.ticketId) : undefined
      // 这条需求当场就有的话（已接单、拿不准没接）跟着回执带回去，由提交的一方当场转告，所以记成已发。
      // 只带这条需求自己的；待决定和结果不在此列，它们由发送方主动去说。
      const now = hub.outbox.pending().filter(item => !proactive(item) && item.channel.thread === message.id)
      for (const item of now) hub.outbox.markSent(item.id)
      return { result, decision: decision ? { kind: decision.kind, reason: decision.reason } : null, ticket: made ? view(made) : null, say: now.map(item => item.text) }
    }
    // Alma 自己接手直接做的事：登记成一张已经在做的单，不研判、不派工。之后它用 report 同步进度。
    if (method === 'POST' && head === 'tracked') {
      const title = optional(body, 'title')
      const project = optional(body, 'project')
      if (project && !hub.projects.some(item => item.name === project)) {
        throw new RequestError(400, `没有登记叫 ${project} 的项目。登记了的：${hub.projects.map(item => item.name).join('、') || '（没有）'}；不属于哪个项目就不写`)
      }
      const message = { id: optional(body, 'id') ?? randomUUID(), conversation: str(body, 'conversation', 'main'), text: str(body, 'text'),
        at: optional(body, 'at') ?? new Date().toISOString(), ...(title ? { title } : {}) }
      return { ticket: view(hub.track(message, project)) }
    }
    if (method === 'POST' && head === 'answers') {
      const option = str(body, 'option')
      const message = { id: optional(body, 'id') ?? randomUUID(), conversation: str(body, 'conversation', 'main'), text: optional(body, 'text') ?? option,
        at: optional(body, 'at') ?? new Date().toISOString() }
      const answered = hub.answer(str(body, 'attention'), option, message)
      await kick()
      return { ticket: view(answered) }
    }
    if (method === 'GET' && head === 'outbox') return { messages: hub.outbox.pending().filter(item => !options.sender || !proactive(item)) }
    // 不属于哪张工单的通知，比如你自己开的 PR 交付结果：经 Alma 主对话告诉你。同一个 key 只发一次。
    // 归到 PR 的带上 pr、tone（飞书挂进这个 PR 的话题），等你放行的再带 approve（头提交）；认不出的就当没带。
    // 带了 state 的记成这个 PR 现在的状态（主卡照它画）：重复的通知也记，执行方重发它时 PR 就在这一步。
    if (method === 'POST' && head === 'notices') {
      const id = key('notice', str(body, 'key'))
      const fresh = !hub.outbox.status(id)
      const given = optional(body, 'pr'), tone = toneOf(optional(body, 'tone')), approve = optional(body, 'approve')
      const pr = given && PR_ID.test(given) ? given : undefined, state = pr && prState(body.state)
      const approval = approvalRequest(body.approval)
      const message: HubMessage = { id, channel: { source: ALMA, thread: 'main', address: {} }, kind: 'reply', text: str(body, 'text'),
        ...(pr ? { pr, ...(approve && /^\w+$/.test(approve) ? { approve } : {}), ...(approval ? { approval } : {}) } : {}), ...(tone ? { tone } : {}) }
      if (pr && state) hub.trackPr(pr, state, tone ?? 'info')
      hub.outbox.send(message)
      callNotifier()
      void options.sender?.pump()
      return { queued: fresh }
    }
    if (method === 'POST' && head === 'outbox' && id && action === 'sent') { hub.outbox.markSent(id); return { ok: true } }
    // 执行方报一个 PR 交付到哪一步了（交付中、关掉了）：记下来，飞书上的主卡跟着换，不发通知。
    if (method === 'POST' && head === 'prs' && !id) {
      const pr = str(body, 'pr'), state = prState(body.state)
      if (!PR_ID.test(pr) || !state) throw new RequestError(400, 'pr 要是 owner/repo#编号，state 要有 project、title、url、status')
      hub.trackPr(pr, state, toneOf(optional(body, 'tone')) ?? 'info')
      return { ok: true }
    }
    // 需要执行方处理的 PR 决定：已消费的记录保留，重启后不会重复执行，反例仍可供评估提示读取。
    if (method === 'GET' && head === 'approvals' && id === 'all') return { approvals: hub.approvals.list({ includeConsumed: true }) }
    if (method === 'GET' && head === 'approvals' && !id) return { approvals: hub.approvals.list() }
    if (method === 'GET' && head === 'counterexamples' && !id) return { counterexamples: hub.approvals.counterexamples() }
    if (method === 'POST' && head === 'approvals' && id === 'done') {
      const pr = str(body, 'pr'), headSha = str(body, 'head'), reason = approvalReason(optional(body, 'reason')), testId = optional(body, 'testId')
      if (!reason) throw new RequestError(400, 'reason 不认识')
      hub.approvals.consume(pr, headSha, reason, testId)
      return { ok: true }
    }
    if (method === 'POST' && head === 'approvals' && id === 'decide') {
      const approvals = decisionBody(body)
      for (const approval of approvals) hub.approvals.save(approval)
      return { ok: true }
    }

    // 查看
    if (method === 'GET' && head === 'alerts') return { items: hub.alerts() }
    if (method === 'GET' && head === 'tickets' && !id) {
      return { tickets: (query.has('all') ? hub.repo.tickets.list() : hub.repo.tickets.open()).map(view) }
    }
    if (method === 'GET' && head === 'tickets' && id && !action) return { ticket: ticket(id) }
    // 开发线：agent 的 hook 报进度上来；你和 Alma 来查。只记账，不触发研判和派工。
    if (method === 'POST' && head === 'sync') {
      if (!Array.isArray(body.events)) throw new RequestError(400, 'events 要是一个列表')
      return hub.lines.apply(body.events)
    }
    // 给 Alma 定时拉的增量汇总：上次拉到现在的变化，代码拼的文字。
    if (method === 'POST' && head === 'digest') return hub.lines.digest(optional(body, 'consumer') ?? 'alma', body.peek === true)
    if (method === 'GET' && head === 'lines') {
      const since = query.has('all') ? undefined : new Date(Date.now() - RECENT_LINES_MS).toISOString()
      if (!id) return { lines: hub.lines.lines(since).map(lineView), received: hub.lines.received() }
      const name = hub.lines.find(id)
      if (!name) throw new RequestError(404, `没有叫 ${id} 的项目有过开发会话，或者这个名字对上了不止一个`)
      const found = hub.lines.project(name, since)
      return { project: found.project, lines: found.lines.map(line => ({ ...lineView(line), sessions: line.sessions })), notes: found.notes, received: hub.lines.received() }
    }
    // 执行方扫描本机项目（带 .bruma/project.yml 的）后整份报上来，替换这台机器上次报的。不认识的字段放过。
    if (method === 'POST' && head === 'projects') {
      const host = str(body, 'host')
      if (!Array.isArray(body.projects)) throw new RequestError(400, 'projects 要是一个列表')
      const projects = (body.projects as Body[]).map((item, index) => {
        if (!item || typeof item !== 'object') throw new RequestError(400, `projects 第 ${index + 1} 项要是键值对`)
        const repo = optional(item, 'repo')
        let agent
        try { agent = item.agent === undefined ? undefined : parseAgent(item.agent, `${str(item, 'name')} 的 agent `) } catch (error) { throw new RequestError(400, String(error instanceof Error ? error.message : error)) }
        return { name: str(item, 'name'), description: str(item, 'description'), host, path: str(item, 'path'), ...(repo ? { repo } : {}), ...(agent ? { agent } : {}), ...(item.delivery === true ? { delivery: true } : {}) }
      })
      const names = projects.map(item => item.name)
      const repeated = names.find((name, index) => names.indexOf(name) !== index)
      if (repeated) throw new RequestError(400, `项目 ${repeated} 报了两次`)
      hub.reportProjects(host, projects)
      return { projects: hub.projects.map(item => item.name) }
    }
    // 执行方要盯的仓库：这台机器上登记了 GitHub 仓库的项目，带上没有工单时用的审查器（按项目默认的 agent 定）。
    if (method === 'GET' && head === 'projects') {
      const rules = options.agents ?? DEFAULT_RULES
      return { projects: hub.projects.filter(item => item.repo && (!query.get('host') || item.host === query.get('host')))
        .map(item => ({ name: item.name, repo: item.repo, path: item.path, ...(item.delivery ? { delivery: true } : {}), reviewer: rules.review[item.agent ?? rules.herdr] })) }
    }
    // 交付要知道的：跟着的 PR，按写代码的 agent 定的审查器。
    if (method === 'GET' && head === 'tickets' && id && action === 'delivery') {
      const target = ticket(id)
      const project = hub.projects.find(item => item.name === target.project)
      const agent = (() => { try { return parseAgent(target.execution?.agent, '') } catch { return 'claude' as const } })()
      return { pr: project?.delivery ? openPr(target) ?? null : null, reviewer: (options.agents ?? DEFAULT_RULES).review[agent] }
    }

    // 执行方那头
    if (method === 'GET' && head === 'events') {
      const who = worker(query)
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' })
      // 先发一行，让对方立刻知道连上了，不用等到第一条广播。
      response.write(': 已连上\n\n')
      const send = (announcement: Announcement) => { if (Dispatch.heardBy(announcement, who)) response.write(`data: ${JSON.stringify(announcement)}\n\n`) }
      // 刚连上先补一遍等着它的活，漏听的广播就这样补上。
      for (const announcement of hub.dispatch.backlog(who)) send(announcement)
      if (hub.outbox.pending().some(ours)) send({ type: 'notify' })
      const unsubscribe = hub.dispatch.subscribe(send)
      const beat = setInterval(() => { response.write(': 还连着\n\n') }, 25_000)
      const version = query.get('version')
      streams.set(response, { worker: who.id, ...(who.host ? { host: who.host } : {}), ...(version ? { version } : {}) })
      response.on('close', () => { clearInterval(beat); unsubscribe(); streams.delete(response) })
      return undefined
    }
    if (method === 'POST' && head === 'jobs' && id === 'claim') {
      const job = hub.dispatch.claim(worker(body))
      const claimed = job && hub.repo.tickets.get(job.ticketId)
      if (!job || !claimed) return { job: null }
      const project = hub.projects.find(item => item.name === claimed.project)
      // 用哪个 agent 按规则现算：同一张单再领一次结果不变，改了规则只影响之后开的会话。
      const said = hub.repo.triggers.get(claimed.origin.triggerId)?.text ?? ''
      const chosen = chooseAgent(options.agents ?? DEFAULT_RULES, { mode: claimed.mode, projectAgent: project?.agent, text: said })
      return { job: { ...job, title: claimed.title, scope: claimed.mandate.scope, project: claimed.project ?? null, mode: claimed.mode ?? null,
        path: project?.path ?? null, repo: project?.repo ?? null, delivery: project?.delivery === true, execution: claimed.execution ?? null, agent: chosen.agent } }
    }
    if (method === 'POST' && head === 'tickets' && id && action) {
      const target = ticket(id)
      if (action === 'started') {
        const assignmentId = optional(body, 'assignmentId') ?? latestAssignment(target)?.id
        if (!assignmentId) throw new RequestError(409, '这张工单没有派工')
        const execution = body.execution as Partial<Execution> | undefined
        if (execution) {
          hub.engine.recordExecution(target.id, { name: target.id.slice(0, SHORT), directory: '', assignment: target.mandate.scope, ...target.execution, ...execution })
        }
        hub.engine.assignmentStarted(target.id, assignmentId)
      } else if (action === 'inputs') {
        // 取走等着的输入，同时记成已投递、已读。
        const running = runningAssignment(target)
        if (!running) throw new RequestError(409, '这张工单现在没有在执行的派工')
        const ids = [...target.undelivered]
        hub.engine.inputsDelivered(target.id, running.id, ids)
        hub.engine.inputsRead(target.id, ids)
        return { inputs: target.inputs.filter(input => ids.includes(input.id)).map(render) }
      } else if (action === 'report') {
        const state = str(body, 'state')
        if (!REPORT_STATES.includes(state)) throw new RequestError(400, `state 要是 ${REPORT_STATES.join('、')} 之一`)
        const options = body.options
        if (options !== undefined && (!Array.isArray(options) || options.some(item => typeof item !== 'string'))) throw new RequestError(400, 'options 要是文字列表')
        const question = body.question === null ? null : optional(body, 'question')
        const fallback = optional(body, 'fallback')
        const direct = hub.direct(target)
        if (direct && question) throw new RequestError(400, '这是你自己接手直接做的事：要他拍板就在对话里直接问他，不经中台转')
        // 做完时摘要里附了项目仓库的 PR：先跟上这个 PR 再报就绪，就绪就不会结束工单，等交付走完。
        // Alma 直接做的事不跟：它报做完就结束，PR 照“你自己开的 PR”交付，结果另行通知。
        const project = hub.projects.find(item => item.name === target.project)
        const pr = state === 'ready' && project?.delivery && project.repo && !direct ? findPr(str(body, 'summary'), project.repo) : undefined
        if (pr) hub.engine.bindThread(target.id, prThread(pr), true)
        hub.engine.report(target.id, { state: state as WorkerReport['state'], summary: str(body, 'summary'),
          ...(question === undefined ? {} : { question }), ...(options ? { options: options as string[] } : {}), ...(fallback === undefined ? {} : { fallback }) })
        const reported = hub.repo.tickets.get(target.id)!
        if (pr && awaitsDelivery(reported)) hub.dispatch.ship(reported)
      } else if (action === 'pr-closed') {
        // 执行方交付走完（合并并核对上线），或 PR 没合并就关了：工单跟着的 PR 关掉，工单随之结束。
        const outcome = str(body, 'outcome')
        if (outcome !== 'merged' && outcome !== 'closed') throw new RequestError(400, 'outcome 要是 merged 或 closed')
        const pr = openPr(target)
        if (!pr) throw new RequestError(409, '这张工单没有跟着还开着的 PR')
        hub.engine.threadClosed(prThread(pr), outcome, optional(body, 'at') ?? new Date().toISOString())
      } else if (action === 'retry') hub.engine.retryTicket(target.id)
      else if (action === 'stop') hub.engine.stopTicket(target.id, optional(body, 'reason'))
      else throw new RequestError(404, `没有这个动作：${action}`)
      await kick()
      return { ticket: view(hub.repo.tickets.get(target.id)!) }
    }
    throw new RequestError(404, `没有这个接口：${method} /${path.join('/')}`)
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost')
    try {
      let raw = ''
      for await (const chunk of request) raw += chunk
      let body: Body = {}
      if (raw.trim()) {
        try { body = JSON.parse(raw) as Body } catch { throw new RequestError(400, '请求内容不是合法的 JSON') }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, '请求内容要是一个 JSON 对象')
      }
      const result = await route(request.method ?? 'GET', url.pathname.split('/').filter(Boolean).map(decodeURIComponent), url.searchParams, body, response)
      if (result !== undefined) response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
    } catch (error) {
      const known = error instanceof RequestError ? { status: error.status, code: 'badRequest' }
        : error instanceof UserError ? { status: error.missing ? 404 : 409, code: error.code } : undefined
      if (!known) report(error)
      if (response.headersSent) { response.end(); return }
      response.writeHead(known?.status ?? 500, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { code: known?.code ?? 'internal', message: known ? (error as Error).message : '中台内部出错，详情见它的日志' } }))
    }
  }

  const server: Server = createServer((request, response) => { void handle(request, response) })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host ?? '127.0.0.1', () => {
      const address = server.address()
      resolve({
        port: typeof address === 'object' && address ? address.port : options.port,
        close: async () => {
          clearInterval(timer)
          clearInterval(puller)
          options.sender?.stop()
          for (const stream of streams.keys()) stream.end()
          await new Promise<void>(done => server.close(() => { done() }))
          await queue
        },
      })
    })
  })
}
