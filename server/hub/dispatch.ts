/**
 * 派工：核心域一有活就广播一声，执行方听到后来领。等着领的活、等着投递的输入都从账本现查，
 * 所以进程重启不丢活；广播只是叫醒的信号，漏听的执行方连上时问一次就能补上。
 */
import { latestAssignment, liveTicket, runningAssignment, waitsForPerson } from '../core/index.ts'
import type { Assignment, ExecutionMode, Executor, Repositories, Ticket } from '../core/index.ts'
import { awaitsDelivery } from './github.ts'
import type { Project } from './projects.ts'

export interface Job { ticketId: string; assignmentId: string }
/** 广播的内容。`host` 是这件事该在哪台机器上做；没有就是哪台都行。 */
export type Announcement = { host?: string } & (
  | { type: 'job'; ticketId: string; assignmentId: string; title: string; project?: string; mode?: ExecutionMode }
  | { type: 'inputs'; ticketId: string }
  | { type: 'stop'; ticketId: string; assignmentId: string; reason: string }
  | { type: 'deliver'; ticketId: string }
  /** 有通知等着说给你：负责说的执行方来取（见 server 的 /outbox）。 */
  | { type: 'notify' }
)
/** 来领活的执行方：`id` 是它的名字，`host` 是它所在的机器，不报就什么活都能领。 */
export interface Worker { id: string; host?: string }

/** 领了却一直没开工的活，过这么久重新放出来给别人领。 */
const LEASE_MS = 120_000

export class Dispatch implements Executor {
  private readonly claims = new Map<string, { worker: string; at: number }>()
  private readonly listeners = new Set<(announcement: Announcement) => void>()

  private readonly repo: Repositories
  /** 一张工单该在哪台机器上做：已经开过工的回原来那台，否则看它的项目登记在哪。 */
  private readonly hostOf: (ticket: Ticket) => string | undefined
  private readonly projectOf: (ticket: Ticket) => Project | undefined
  private readonly clock: () => number

  constructor(repo: Repositories, hostOf: (ticket: Ticket) => string | undefined, clock: () => number = Date.now, projectOf: (ticket: Ticket) => Project | undefined = () => undefined) {
    this.repo = repo; this.hostOf = hostOf; this.projectOf = projectOf; this.clock = clock
  }

  start(ticket: Ticket, assignment: Assignment): void { this.announce(this.job(ticket, assignment)) }
  deliver(ticket: Ticket): void { this.announce(this.addressed({ type: 'inputs', ticketId: ticket.id }, ticket)) }
  /** agent 报了带 PR 的就绪：叫执行方去交付。 */
  ship(ticket: Ticket): void { this.announce(this.addressed({ type: 'deliver', ticketId: ticket.id }, ticket)) }
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.claims.delete(assignment.id)
    this.announce(this.addressed({ type: 'stop', ticketId: ticket.id, assignmentId: assignment.id, reason }, ticket))
  }

  /** 有新的通知等着说：喊一声。 */
  notify(): void { this.announce({ type: 'notify' }) }

  /** 订阅广播；返回值用来取消订阅。 */
  subscribe(listener: (announcement: Announcement) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private announce(announcement: Announcement): void {
    for (const listener of this.listeners) listener(announcement)
  }
  private addressed(announcement: Announcement, ticket: Ticket): Announcement {
    const host = this.hostOf(ticket)
    return { ...announcement, ...(host ? { host } : {}) }
  }
  private job(ticket: Ticket, assignment: Assignment): Announcement {
    return this.addressed({ type: 'job', ticketId: ticket.id, assignmentId: assignment.id, title: ticket.title,
      ...(ticket.project ? { project: ticket.project } : {}), ...(ticket.mode ? { mode: ticket.mode } : {}) }, ticket)
  }
  /** 执行方刚连上时补一遍：现在等它领的活、等它收的输入、等它交付的 PR，按广播的格式给出。 */
  backlog(worker: Worker): Announcement[] {
    const jobs = this.waiting(worker).map(item => { const ticket = this.repo.tickets.get(item.ticketId)!; return this.job(ticket, latestAssignment(ticket)!) })
    const inputs = this.takeDeliveries(worker).map(id => this.addressed({ type: 'inputs', ticketId: id }, this.repo.tickets.get(id)!))
    const ships = this.repo.tickets.active().reverse().filter(ticket => this.projectOf(ticket)?.delivery && awaitsDelivery(ticket) && this.fits(ticket, worker))
      .map(ticket => this.addressed({ type: 'deliver', ticketId: ticket.id }, ticket))
    return [...jobs, ...inputs, ...ships]
  }
  /** 这条广播是不是该让这个执行方听到。 */
  static heardBy(announcement: Announcement, worker: Worker): boolean {
    return !worker.host || !announcement.host || announcement.host === worker.host
  }
  private fits(ticket: Ticket, worker: Worker): boolean {
    const host = this.hostOf(ticket)
    return !worker.host || !host || host === worker.host
  }

  /** 这个执行方现在能领的活，先接的单在前。别人领了还没过期的不算。 */
  waiting(worker: Worker = { id: 'anyone' }): Job[] {
    const now = this.clock()
    return this.repo.tickets.active().reverse().flatMap(ticket => {
      const assignment = latestAssignment(ticket)
      if (!liveTicket(ticket) || assignment?.state !== 'pending' || waitsForPerson(ticket) || !this.fits(ticket, worker)) return []
      const claim = this.claims.get(assignment.id)
      const taken = claim && claim.worker !== worker.id && now - claim.at < LEASE_MS
      return taken ? [] : [{ ticketId: ticket.id, assignmentId: assignment.id }]
    })
  }
  /** 领一条活。同一个执行方在开工前再来问，拿回的是同一条。 */
  claim(worker: Worker = { id: 'anyone' }): Job | undefined {
    const jobs = this.waiting(worker)
    const job = jobs.find(item => this.claims.get(item.assignmentId)?.worker === worker.id) ?? jobs[0]
    if (job) this.claims.set(job.assignmentId, { worker: worker.id, at: this.clock() })
    return job
  }
  /** 这个执行方手上有新输入等着收的工单。收下并回报之后就不再出现。 */
  takeDeliveries(worker: Worker = { id: 'anyone' }): string[] {
    return this.repo.tickets.active().reverse()
      .filter(ticket => liveTicket(ticket) && !!runningAssignment(ticket) && ticket.undelivered.length > 0 && this.fits(ticket, worker))
      .map(ticket => ticket.id)
  }
}
