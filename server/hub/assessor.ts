/**
 * 研判器：先让 Jev 筛掉有把握不是要做的事，剩下的交给大模型判断接单、不接还是拿不准。
 * 没配大模型时（联调用的固定答案）按阈值直接采用判断器带概率的答案。
 */
import { UserError } from '../core/index.ts'
import type { AssessmentOutcome, Assessor, Candidate, Engine, ExecutionMode, Repositories } from '../core/index.ts'
import { alertOutcome, isAlertSource, type AlertSources } from './alerts.ts'
import type { LlmJudge, Ruling } from './llm.ts'
import type { Project } from './projects.ts'

/** 一个答案和它的概率。 */
export interface Answer<T> { value: T; p: number }
export interface Judgement {
  /** 这是不是一件要执行的事。 */
  work: Answer<boolean>
  /** 属于哪个项目；null 表示不属于任何登记的项目。 */
  project: Answer<string | null>
  /** 需要持续对话（herdr），还是一轮能做完（headless）。 */
  mode: Answer<ExecutionMode>
}
/** 判断器：以后接 Jev，它只给答案和概率，不产文字。 */
export type Judge = (request: { text: string; projects: readonly Project[] }) => Promise<Judgement>
/** 每个问题的采用阈值：概率达到才直接采用，达不到算拿不准。 */
export type Thresholds = Record<keyof Judgement, number>
export const DEFAULT_THRESHOLDS: Thresholds = { work: 0.85, project: 0.85, mode: 0.85 }
/** Jev 认定“不是要做的事”、把握达到这个数，就直接不接，不再问大模型。 */
export const FILTER = 0.95

const TITLE_LENGTH = 40

/** 标题：用 Alma 附的，没有就截取原话第一行。 */
export function titled(text: string, given?: unknown): string {
  const line = text.trim().split('\n')[0] ?? ''
  return typeof given === 'string' && given.trim() ? given.trim() : line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH)}…` : line
}
/** 范围用你的原话；标题用 Alma 附的，没有就用大模型起的（`suggested`），再没有就截取原话。 */
function wording(candidate: Candidate, suggested?: string): { title: string; scope: string } {
  const primary = candidate.triggers.at(-1)!
  const given = typeof primary.meta.title === 'string' && primary.meta.title.trim() ? primary.meta.title : suggested ? titled(suggested) : undefined
  return { title: titled(primary.text, given), scope: candidate.triggers.map(trigger => trigger.text).join('\n') }
}

/** 一次判断的结论；`unsure` 表示拿不准没接，要另外通知你，`why` 是大模型说的原因。 */
export type Verdict = { outcome: AssessmentOutcome; unsure: boolean; why?: string }

export function verdict(candidate: Candidate, judgement: Judgement, projects: readonly Project[], thresholds: Thresholds = DEFAULT_THRESHOLDS): Verdict {
  const audit = { judgement, thresholds }
  const { title, scope } = wording(candidate)
  const { work, project, mode } = judgement
  const sure = work.p >= thresholds.work
  if (sure && !work.value) return { outcome: { kind: 'ignore', reason: { code: 'notWork' }, audit }, unsure: false }
  const known = project.value === null || projects.some(item => item.name === project.value)
  if (!sure || !known || project.p < thresholds.project) return { outcome: { kind: 'ignore', reason: { code: 'unsure' }, audit }, unsure: true }
  return {
    unsure: false,
    outcome: {
      kind: 'accept', title, scope, reason: { code: 'judged' }, acknowledgement: `已接单：${title}`, audit,
      ...(project.value ? { project: project.value } : {}),
      // 执行方式拿不准时走持续对话：你能看到过程，也能随时接管。
      mode: mode.p >= thresholds.mode ? mode.value : 'herdr',
    },
  }
}

/** 大模型的结论变成决定：有把握才接或不接，没把握就是拿不准。 */
export function ruled(candidate: Candidate, ruling: Ruling, audit: Record<string, unknown>): Verdict {
  if (!ruling.sure) return { outcome: { kind: 'ignore', reason: { code: 'unsure' }, audit }, unsure: true, ...(ruling.reason ? { why: ruling.reason } : {}) }
  if (!ruling.work) return { outcome: { kind: 'ignore', reason: { code: 'notWork' }, audit }, unsure: false }
  const { title, scope } = wording(candidate, ruling.title)
  return {
    unsure: false,
    outcome: { kind: 'accept', title, scope, reason: { code: 'judged' }, acknowledgement: `已接单：${title}`, audit, mode: ruling.mode, ...(ruling.project ? { project: ruling.project } : {}) },
  }
}

/**
 * 接在核心域的研判接口上。进行中的研判记在账本里（线程上的 evaluating），`drain` 每次从账本现查，
 * 所以进程重启后没判完的会接着判；核心域的 `request` 只是提醒有活，这里不用另外排队。
 */
export class JudgeAssessor implements Assessor {
  private readonly judge: Judge
  private readonly listed: () => readonly Project[]
  private readonly thresholds: Thresholds
  private readonly llm: LlmJudge | undefined
  private readonly admits: ((rules: readonly string[]) => boolean) | undefined
  private readonly alertSources: AlertSources
  /** `projects` 传函数时每次研判现取：执行方报上来的项目会变。`admits` 是准入放不放行告警开单（见 alertOutcome），`alertSources` 是来源表。 */
  constructor(judge: Judge, projects: readonly Project[] | (() => readonly Project[]),
    options: { thresholds?: Thresholds | undefined; llm?: LlmJudge | undefined; admits?: (rules: readonly string[]) => boolean; alertSources?: AlertSources | undefined } = {}) {
    this.judge = judge; this.listed = typeof projects === 'function' ? projects : () => projects
    this.thresholds = options.thresholds ?? DEFAULT_THRESHOLDS; this.llm = options.llm; this.admits = options.admits; this.alertSources = options.alertSources ?? {}
  }
  private get projects(): readonly Project[] { return this.listed() }

  request(): void {}

  /** 处理完所有进行中的研判；`unsure` 在记下“拿不准，没接”之后被调用，用来通知你，`why` 是大模型说的原因。 */
  async drain(engine: Pick<Engine, 'candidate' | 'candidateDelivered' | 'decide'>, repo: Pick<Repositories, 'threads' | 'decisions'>, unsure: (candidate: Candidate, why?: string) => void): Promise<void> {
    for (const thread of repo.threads.active()) {
      const held = thread.evaluating?.triggerIds[0]
      const candidate = held ? engine.candidate(held) : undefined
      if (!candidate) continue
      engine.candidateDelivered(candidate.evalId)
      // 告警自带告警项和状态，按处置表判，不问 Jev 和大模型。
      const result = isAlertSource(this.alertSources, thread.ref.source) ? { unsure: false, outcome: alertOutcome(candidate, repo.decisions.byThread(thread.key), this.alertSources, this.admits) } : await this.assess(candidate)
      try { engine.decide(candidate.triggers[0]!.id, { ...result.outcome, evalId: candidate.evalId }) }
      catch (error) {
        // 等判断的时候这次研判已经过期或被新的取代，结果作废。
        if (error instanceof UserError && error.code === 'evalFinished') continue
        throw error
      }
      if (result.unsure) unsure(candidate, result.why)
    }
  }
  private async assess(candidate: Candidate): Promise<Verdict> {
    const request = { text: candidate.triggers.map(trigger => trigger.text).join('\n'), projects: this.projects }
    const failed = (audit: Record<string, unknown>): Verdict => ({ unsure: false, outcome: { kind: 'unavailable', reason: { code: 'judgeFailed' }, audit } })
    if (!this.llm) {
      try { return verdict(candidate, await this.judge(request), this.projects, this.thresholds) }
      catch (error) { return failed({ error: String(error) }) }
    }
    // Jev 有把握不是要做的事就到此为止；它出错不挡路，照样交给大模型。两边的答案都记进审计栏，留作以后校准的样本。
    let jev: Judgement | { error: string }
    try {
      jev = await this.judge(request)
      if (!jev.work.value && jev.work.p >= FILTER) return { unsure: false, outcome: { kind: 'ignore', reason: { code: 'notWork' }, audit: { jev } } }
    } catch (error) { jev = { error: String(error) } }
    try {
      const llm = await this.llm(request)
      return ruled(candidate, llm, { jev, llm })
    } catch (error) { return failed({ jev, error: String(error) }) }
  }
}
