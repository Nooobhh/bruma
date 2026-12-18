/** 中台的存储：核心域的账本、发件箱，加上开发线账本。内存版只用于测试和一次性运行，落盘用 SqliteStore。 */
import { MemoryRepositories } from '../core/index.ts'
import type { OutboundMessage, Outbox, Repositories } from '../core/index.ts'
import { MemoryOutbox } from './outbox.ts'
import { MemoryLineStore, type LineStore } from './lines.ts'
import type { PrState, Tone } from '../../shared/notice.ts'
import type { Project } from './projects.ts'
import type { Approval, ApprovalReason } from '../../shared/approval.ts'
export type { Approval, ApprovalDecision, ApprovalReason, ApprovalRequest, ApprovalTest } from '../../shared/approval.ts'

/** 发件箱除了核心域用的排队、撤回，还要让发送方取走待发的消息、记下已发。 */
export interface HubOutbox extends Outbox {
  /** 还没发出去的消息，按排队顺序。 */
  pending(): OutboundMessage[]
  markSent(id: string): void
}
/** 执行方扫描本机项目后报上来的项目，按机器存：一台机器每次报的是它的全部项目，整份替换。 */
export interface ProjectStore {
  /** 各台机器报上来的，按机器名排。 */
  reported(): Record<string, Project[]>
  replace(host: string, projects: Project[]): void
}
/**
 * 一个 PR 现在的状态（主卡照它画）和飞书上主卡的消息编号（还没发成就没有）、状态什么时候变的。
 * 改版前记下的只有消息编号（和那时主卡的正文），没有状态：接着往它的话题里回，主卡等新状态来了再换。
 */
export interface PrCard extends Partial<PrState> { message?: string; tone?: Tone; at?: string }
/** 各 PR 的主卡，按 `owner/repo#编号` 存；重启后接着往同一个话题里回。 */
export interface PrCardStore {
  get(pr: string): PrCard | undefined
  save(pr: string, card: PrCard): void
}
/** 一条需要人工处理或已处理的 PR 决定。旧账本记录没有 reason/decision 时按 review-limit/approve 解释。 */
export interface ApprovalStore {
  list(options?: { includeConsumed?: boolean }): Approval[]
  /** 同一 PR、头提交和原因的重试会覆盖原记录。 */
  save(approval: Approval): void
  consume(pr: string, head: string, reason: ApprovalReason, testId?: string): void
  remove(pr: string): void
  counterexamples(): Approval[]
}

export const approvalKey = (item: Pick<Approval, 'pr' | 'head' | 'reason'> & Partial<Pick<Approval, 'testId'>>): string => `${item.pr}|${item.head}|${item.reason ?? 'review-limit'}|${item.testId ?? ''}`
export interface HubStore { repo: Repositories; outbox: HubOutbox; lines: LineStore; projects: ProjectStore; prCards: PrCardStore; approvals: ApprovalStore; close?(): void }

export class MemoryProjectStore implements ProjectStore {
  private readonly byHost = new Map<string, Project[]>()
  reported(): Record<string, Project[]> { return Object.fromEntries([...this.byHost].sort(([a], [b]) => a.localeCompare(b))) }
  replace(host: string, projects: Project[]): void { this.byHost.set(host, projects) }
}

export class MemoryStore implements HubStore {
  readonly repo = new MemoryRepositories()
  readonly outbox = new MemoryOutbox()
  readonly lines = new MemoryLineStore()
  readonly projects = new MemoryProjectStore()
  private readonly cards = new Map<string, PrCard>()
  readonly prCards: PrCardStore = { get: pr => this.cards.get(pr), save: (pr, card) => { this.cards.set(pr, card) } }
  private readonly approved = new Map<string, Approval>()
  readonly approvals: ApprovalStore = { list: options => [...this.approved.values()].filter(item => options?.includeConsumed || !item.consumedAt), save: approval => { this.approved.set(approvalKey(approval), approval) },
    consume: (pr, head, reason, testId) => { const key = approvalKey({ pr, head, reason, testId }); const item = this.approved.get(key); if (item) this.approved.set(key, { ...item, consumedAt: new Date().toISOString() }) },
    remove: pr => { for (const [key, item] of this.approved) if (item.pr === pr) this.approved.delete(key) },
    counterexamples: () => [...this.approved.values()].filter(item => item.reason === 'evaluator-dispute' && item.decision === 'counterexample') }
}
