/** 中台的装配：把来源、准入、研判器、派工、发件箱接到核心域上。存储不传就用内存版，进程一停数据就没了。 */
import { Engine, UserError, key, latestAssignment, latestReport } from '../core/index.ts'
import type { ActorRef, DomainEvent, OutboundMessage, ReceiveResult, Repositories, Ticket } from '../core/index.ts'
import { alertTrigger, alertView, isAlertSource, type AlertEvent, type AlertSources, type AlertView } from './alerts.ts'
import { almaTrigger, type AlmaMessage } from './alma.ts'
import { JudgeAssessor, titled, type Judge, type Thresholds } from './assessor.ts'
import { Dispatch } from './dispatch.ts'
import { ownPr } from './github.ts'
import { Lines } from './lines.ts'
import type { LlmJudge } from './llm.ts'
import { tag, type PrState, type Tone } from '../../shared/notice.ts'
import { soloPolicy } from './policy.ts'
import type { Project } from './projects.ts'
import { MemoryStore, type ApprovalStore, type HubOutbox, type HubStore, type PrCardStore } from './store.ts'

/** Alma 自己接手直接做的事记在这个“机器”名下：执行方各有自己的机器名，对不上，所以听不到、也领不走。 */
export const DIRECT_HOST = 'alma'
/** 给人看的短编号长度：通知里只写编号的前这么多位。 */
export const SHORT = 8
/** 没带默认选项的待决定（高风险的）：问了这么久还没人答就提醒一次，之后每天一次。 */
export const WAIT_MS = 3 * 60 * 60_000
const DAY_MS = 24 * 60 * 60_000
/** 按编号或它的开头几位找：完全一致的优先；否则至少要写够短编号的长度，而且只对上一个才算，对上不止一个不猜。 */
export function byPrefix<T>(items: readonly T[], idOf: (item: T) => string | undefined, wanted: string): T | undefined {
  const exact = items.find(item => idOf(item) === wanted)
  if (exact || wanted.length < SHORT) return exact
  const matches = items.filter(item => idOf(item)?.startsWith(wanted))
  return matches.length === 1 ? matches[0] : undefined
}

export interface HubOptions {
  /** 你在 Alma 里的身份。 */
  owner: ActorRef
  projects: readonly Project[]
  /** 初筛用的 Jev；没配 `llm` 时（联调用的固定答案）它的答案按阈值直接采用。 */
  judge: Judge
  /** Jev 筛过之后做判断的大模型。 */
  llm?: LlmJudge
  thresholds?: Thresholds
  /** 账本和发件箱存在哪；不传用内存版。 */
  store?: HubStore
  now?: () => string
  /** 待决定等你多久，见 `WAIT_MS`；hub.yml 的 `wait`（分钟）。 */
  waitMs?: number
  /** 去拉告警的办法（收件服务里来源表上的来源）：给上次收到的最新一条的时间，拿回那一刻和之后的。不传就不拉。 */
  alerts?: (since?: string) => Promise<AlertEvent[]>
  /** 真开工单的告警项（`ALERTS_TICKETS`）；不传就全部只记账。 */
  alertTickets?: readonly string[]
  /** 来源表（hub.yml 的 `alerts`）：收哪些来源的告警、哪些告警项开单归哪个项目。不传就不认任何告警来源。 */
  alertSources?: AlertSources
}

export class Hub {
  readonly repo: Repositories
  readonly outbox: HubOutbox
  readonly dispatch: Dispatch
  readonly engine: Engine
  /** 开发线账本：只记账，和工单互不影响。 */
  readonly lines: Lines
  /** 飞书上各 PR 的主卡。 */
  readonly prCards: PrCardStore
  /** 你在飞书上放行、执行方还没用掉的 PR。 */
  readonly approvals: ApprovalStore
  private readonly assessor: JudgeAssessor
  private readonly events: DomainEvent[] = []
  private caughtUp = false

  private readonly options: HubOptions
  private readonly store: HubStore

  constructor(options: HubOptions) {
    this.options = options
    const store = this.store = options.store ?? new MemoryStore()
    this.repo = store.repo
    this.outbox = store.outbox
    this.lines = new Lines(store.lines, options.now)
    this.prCards = store.prCards
    this.approvals = store.approvals
    this.dispatch = new Dispatch(this.repo,
      ticket => this.direct(ticket) ? DIRECT_HOST : ticket.execution?.host ?? this.projects.find(item => item.name === ticket.project)?.host,
      Date.now,
      ticket => this.projects.find(item => item.name === ticket.project))
    const policy = soloPolicy(options.owner, options.alertTickets, options.alertSources)
    this.assessor = new JudgeAssessor(options.judge, () => this.projects, { thresholds: options.thresholds, llm: options.llm, admits: policy.admitsInferred, alertSources: options.alertSources })
    this.engine = new Engine({
      repo: this.repo,
      policy: () => policy,
      scope: { scope: () => ({ listened: true, observed: false }) },
      assessor: this.assessor,
      executor: this.dispatch,
      outbox: this.outbox,
      emit: event => { this.events.push(event) },
      ...(options.now ? { now: options.now } : {}),
      attentionLapseMs: this.waitMs,
    })
  }

  /**
   * 认得的项目：执行方扫描本机报上来的，加上 hub.yml 里写的（只补报上来的没有的名字，迁移期间兜底）。
   * 同名的以报上来的为准；两台机器报了同名项目，按机器名先报的那台算。
   */
  get projects(): readonly Project[] {
    const found: Project[] = []
    for (const list of Object.values(this.store.projects.reported())) for (const project of list) if (!found.some(item => item.name === project.name)) found.push(project)
    return [...found, ...this.options.projects.filter(project => !found.some(item => item.name === project.name))]
  }
  /** 一台机器报上它现在的全部项目，整份替换它上次报的。 */
  reportProjects(host: string, projects: Project[]): void {
    this.store.projects.replace(host, projects.map(project => ({ ...project, host })))
  }

  /** PR 的状态一变就叫它：飞书接上时由它把这个 PR 的主卡换成新的。 */
  prChanged: (pr: string) => void = () => {}
  /**
   * 执行方报来一个 PR 现在的状态（交付到哪一步了，或者随 PR 通知带来的）：记下来，主卡照它画。
   * 和上次一样（状态、颜色、标题都没变）就不动，主卡上的时间还是状态变的那一刻；没开过主卡的 PR 关掉了（muted）也不记，用不着为它开一张。
   */
  trackPr(pr: string, state: PrState, tone: Tone): void {
    const old = this.prCards.get(pr)
    if (!old && tone === 'muted') return
    if (old?.status === state.status && old.tone === tone && old.title === state.title) return
    this.prCards.save(pr, { ...(old?.message ? { message: old.message } : {}), ...state, tone, at: this.now() })
    this.prChanged(pr)
  }

  /** 待决定等你多久：带默认的到点按默认继续，没带的到点提醒。 */
  private get waitMs(): number { return this.options.waitMs ?? WAIT_MS }

  private now(): string { return this.options.now?.() ?? new Date().toISOString() }

  /** Alma 交来你的一条新请求。 */
  request(message: AlmaMessage): ReceiveResult {
    return this.engine.receive(almaTrigger(message, this.options.owner))
  }

  private get alertSources(): AlertSources { return this.options.alertSources ?? {} }
  private alertThreads() { return this.repo.threads.list().filter(thread => isAlertSource(this.alertSources, thread.ref.source)) }
  /**
   * 去拉一次各来源的告警，收进账本等研判；返回新收下几条。从哪条接着拉不另外记，看账本里最新一条告警的时间：
   * 中台停了多久、拉失败几次，恢复后都从那里接上。
   */
  async pull(): Promise<number> {
    if (!this.options.alerts) return 0
    const since = this.alertThreads().map(thread => thread.lastAt ?? '').sort().at(-1) || undefined
    const events = await this.options.alerts(since)
    return [...events].sort((a, b) => a.at.localeCompare(b.at)).filter(event => this.engine.receive(alertTrigger(event)) === 'stored').length
  }
  /** 各告警项现在的样子：还没恢复的对象、本来会开的单。 */
  alerts(): AlertView[] {
    return this.alertThreads().map(thread => alertView(thread, this.repo.decisions.byThread(thread.key), id => this.repo.triggers.get(id), this.alertSources))
  }

  /** 这张单是不是 Alma 自己接手直接做的：中台只记账，不派给执行方，也不替它通知你。 */
  direct(ticket: Pick<Ticket, 'origin'>): boolean { return this.repo.triggers.get(ticket.origin.triggerId)?.meta.direct === true }
  /** 这张单是不是告警开出来的。 */
  fromAlert(ticket: Pick<Ticket, 'origin'>): boolean { return isAlertSource(this.alertSources, this.repo.triggers.get(ticket.origin.triggerId)?.source ?? '') }

  /**
   * Alma 自己接手了一件事，来登记一声：不研判、不派工，直接开一张已经在做的单，之后它用回报同步进度。
   * 同一条消息登记两遍，拿回的是同一张单。
   */
  track(message: AlmaMessage, project?: string): Ticket {
    const trigger = almaTrigger(message, this.options.owner)
    trigger.meta.direct = true
    this.engine.receive(trigger)
    const decision = this.engine.decide(trigger.id, { kind: 'accept', title: titled(message.text, message.title), scope: message.text, reason: { code: 'direct' }, ...(project ? { project } : {}) })
    const ticket = decision.ticketId ? this.repo.tickets.get(decision.ticketId) : undefined
    if (!ticket) throw new UserError('unknownTicket')
    const assignment = latestAssignment(ticket)
    if (assignment?.state === 'pending') this.engine.assignmentStarted(ticket.id, assignment.id)
    return this.repo.tickets.get(ticket.id)!
  }

  /**
   * Alma 交来你对一条待决定的回答：待决定编号、你选的选项、你那条消息。只认第一次，且必须是给出的选项之一；
   * 被拒收的回答什么都不改，原因在抛出的 UserError 里。
   */
  answer(attentionId: string, option: string, message: AlmaMessage): Ticket {
    // 通知里给的是短编号，所以认前缀。
    const ticket = byPrefix(this.repo.tickets.open(), item => item.attention?.id, attentionId)
    const origin = ticket && this.repo.triggers.get(ticket.origin.triggerId)?.threads[0]
    if (!ticket?.attention || !origin) throw new UserError('unknownAttention')
    return this.engine.answerAttention(ticket.id, ticket.attention.id, option.trim(), almaTrigger(message, this.options.owner, origin))
  }

  /**
   * 发件箱里这条是不是在问一个还没答、带选项的待决定（头一次问，或之后的提醒）；是就给出那张单，飞书据此发成按钮卡片。
   * 编号和 `notify` 里排进发件箱时的一致：头一次问是核心域的 attention-reply，提醒按轮次。
   */
  asking(message: OutboundMessage): Ticket | undefined {
    const ticket = message.ticketId ? this.repo.tickets.get(message.ticketId) : undefined
    const attention = ticket?.attention
    if (!ticket || !attention?.options || attention.answer || attention.lapsed) return undefined
    if (message.id === key('attention-reply', attention.id)) return ticket
    const rounds = attention.at ? Math.floor((Date.parse(this.now()) - Date.parse(attention.at)) / DAY_MS) + 1 : -1
    for (let round = 0; round <= rounds; round++) if (message.id === key('reminder', attention.id, String(round))) return ticket
    return undefined
  }

  /** 推进一步：启动到期的研判，处理排队的判断，到点的待决定按默认继续，把该发的通知排进发件箱。 */
  async tick(): Promise<void> {
    this.engine.evaluateDue()
    this.engine.lapseAttentions()
    await this.assessor.drain(this.engine, this.repo, (candidate, why) => {
      const trigger = candidate.triggers.at(-1)!
      // Alma 按 Markdown 排版，原因和原话之间空一行。
      const text = `拿不准要不要接，这次没接：${trigger.text}${why ? `\n\n原因：${why}` : ''}`
      if (trigger.channel) this.outbox.send({ id: key('unsure', candidate.evalId), channel: trigger.channel, kind: 'notice', text })
    })
    this.notify()
  }

  /** 需要你决定的事和可以用的结果各发一次；发过的不会重复排队。 */
  private notify(): void {
    for (const ticket of this.repo.tickets.open()) {
      const attention = ticket.attention
      // Alma 直接做的事由它自己在对话里跟你说，中台不再让它转述一遍。
      if (!attention || attention.answer || this.direct(ticket)) continue
      const channel = this.repo.triggers.get(attention.triggerId ?? ticket.origin.triggerId)?.channel
      if (attention.lapsed) {
        // 到点没人答、按默认继续了：告诉你一声，只说一次。
        // 要发送方主动推给你，得是 reply：notice 只在交需求时当场带回，不会主动发。
        if (channel) this.outbox.send({ id: key('defaulted', attention.id), channel, kind: 'reply', ticketId: ticket.id,
          text: `${label(ticket)}**按默认继续了**（${ticket.title}）\n\n选了：${attention.lapsed.option}` })
        continue
      }
      // Alma 按 Markdown 排版，单个换行会被并成一行，所以各部分之间空一行，选项写成列表。
      const short = attention.id.slice(0, SHORT)
      // 只给问题和选项（背景由提问的一方写在问题里）；末尾一行给 Alma 看（Alma 不显示 HTML 注释），
      // 告诉它你回复后该怎么交回中台，不靠它自己想起来用哪个技能。
      const choice = (head: string) => [`${label(ticket)}**${head}**（${ticket.title}）`, attention.question,
        attention.options!.map(option => `- ${option}`).join('\n'),
        ...(attention.fallback ? [`推荐：${attention.fallback}。${attention.lapsesAt ? `${clock(attention.lapsesAt)} 前` : '到点'}不回，就按它继续`] : []),
        `编号 \`${short}\``,
        `<!-- 给 Alma：这是 bruma 中台的待决定，不是你的例行任务。他回复其中一个选项时，运行 bruma answer ${short} "<选项原文>"，把命令的结果告诉他；不要转给别的任务。 -->`].join('\n\n')
      const text = attention.options ? choice('需要你决定') : `${label(ticket)}**需要你回答**（${ticket.title}）\n\n${attention.question}`
      this.engine.reply({ purpose: 'attention', ticketId: ticket.id, question: attention.question, text })
      // 没带默认的（高风险的）不会自己继续：问了 3 小时还没答就提醒，之后每天一次。
      if (attention.options && !attention.fallback && attention.at && channel) {
        const waited = Date.parse(this.now()) - Date.parse(attention.at)
        if (waited >= this.waitMs) {
          const round = Math.floor((waited - this.waitMs) / DAY_MS)
          this.outbox.send({ id: key('reminder', attention.id, String(round)), channel, kind: 'reply', ticketId: ticket.id, text: choice('还在等你决定') })
        }
      }
    }
    // 进程刚起来时把账本里结束的工单过一遍：上次停在“工单结束了、结果还没排进发件箱”之间的，这里补上。
    const ended = this.caughtUp ? this.events.splice(0).flatMap(event => event.type === 'ticket.ended' ? [event.data.ticketId] : [])
      : this.repo.tickets.list().filter(ticket => ticket.ended).map(ticket => ticket.id)
    this.caughtUp = true
    this.events.length = 0
    for (const id of ended) {
      const ticket = this.repo.tickets.get(id)
      const outcome = ticket?.ended?.by === 'executor' ? ticket.ended.outcome : undefined
      if (!ticket || (outcome !== 'merged' && outcome !== 'completed') || this.direct(ticket)) continue
      const summary = latestReport(ticket)?.summary
      const head = `${label(ticket)}**${outcome === 'merged' ? '已完成，PR 已合并' : '已完成'}**（${ticket.title}）`
      // once：一张工单的结果只发一次。重启时会把结束的工单再过一遍，通知的措辞改过也不能重发。
      this.engine.reply({ purpose: 'result', ticketId: ticket.id, once: true, text: summary ? `${head}\n\n${summary}` : head })
    }
  }
}

/** 通知第一行开头标上工单的项目和它的 PR 编号；不归哪个项目的不标。 */
function label(ticket: Ticket): string {
  return tag(ticket.project, ownPr(ticket)?.number)
}

/** 北京时间的“几点几分”，给截止时间用。 */
function clock(at: string): string {
  return new Date(Date.parse(at) + 8 * 60 * 60_000).toISOString().slice(11, 16)
}
