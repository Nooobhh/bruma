/**
 * 用哪个 agent 的规则，写在中台配置的 `agents` 里：
 * - herdr 会话：项目登记的 agent，没写用全局默认；你在需求里点名“用 codex”“用 claude”时按你说的。
 * - 无头执行：统一用 Codex。
 * - 审查（交付流程里用）：另起只读的 Codex，按写代码的 agent 定深度。
 * 模型不在这里定：一律跟执行方那台机器上 Codex 自己的默认（~/.codex/config.toml）。模型名能不能用、走哪条路由
 * 是那台机器上的事（有的路由只认特定写法的名字），中台写了也核对不了，写错就静默卡在限流上。
 */
import type { ExecutionMode } from '../core/index.ts'
import { RulesError, parseAgent, type Agent } from '../../shared/agents.ts'

export const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
export type Effort = typeof EFFORTS[number]
/** 一个 Codex 审查器，模型跟执行方本机 Codex 的默认。 */
export interface Reviewer { effort: Effort }
export interface AgentRules {
  /** herdr 会话默认用哪个 agent。 */
  herdr: Agent
  /** 按写代码的 agent 定审查器。 */
  review: Record<Agent, Reviewer>
}
export const DEFAULT_RULES: AgentRules = { herdr: 'claude', review: { claude: { effort: 'xhigh' }, codex: { effort: 'high' } } }

const NO_MODEL = '模型跟执行方本机 Codex 的默认（~/.codex/config.toml），不在中台配'

export function parseAgentRules(raw: unknown): AgentRules {
  if (raw === undefined) return DEFAULT_RULES
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RulesError('agents 要是键值对')
  const { herdr, review, ...extra } = raw as Record<string, unknown>
  if ('headless' in extra) throw new RulesError(`agents 里不再写 headless：无头执行固定用 Codex，${NO_MODEL}`)
  if (Object.keys(extra).length) throw new RulesError(`agents 里不认识 ${Object.keys(extra).join('、')}，只有 herdr、review`)
  if (review !== undefined && (!review || typeof review !== 'object')) throw new RulesError('agents.review 要按 agent 写，例如 claude: { effort: xhigh }')
  const reviewers = (review ?? {}) as Record<string, unknown>
  for (const name of Object.keys(reviewers)) parseAgent(name, 'agents.review 的键')
  const reviewer = (agent: Agent): Reviewer => {
    const item = reviewers[agent] as Record<string, unknown> | undefined
    if (item === undefined) return DEFAULT_RULES.review[agent]
    if (!item || typeof item !== 'object') throw new RulesError(`agents.review.${agent} 要是键值对`)
    const { effort = DEFAULT_RULES.review[agent].effort, ...rest } = item
    if ('model' in rest) throw new RulesError(`agents.review.${agent} 不再写 model：${NO_MODEL}`)
    if (Object.keys(rest).length) throw new RulesError(`agents.review.${agent} 里不认识 ${Object.keys(rest).join('、')}，只有 effort`)
    if (!EFFORTS.includes(effort as Effort)) throw new RulesError(`agents.review.${agent} 的 effort 只能是 ${EFFORTS.join('、')}`)
    return { effort: effort as Effort }
  }
  return {
    herdr: herdr === undefined ? DEFAULT_RULES.herdr : parseAgent(herdr, 'agents.herdr '),
    review: { claude: reviewer('claude'), codex: reviewer('codex') },
  }
}

/** 需求原话里点名的 agent：“用 codex 做”“让 Claude Code 改”这类。 */
export function namedAgent(text: string): Agent | undefined {
  const found = /(?:用|让|交给|叫)\s*(claude(?:\s*code)?|codex)/i.exec(text)?.[1]?.toLowerCase()
  return found ? (found.startsWith('claude') ? 'claude' : 'codex') : undefined
}

/** 这件活交给哪个 agent。点名最优先；没点名时无头用 Codex，herdr 看项目、再看默认。 */
export function chooseAgent(rules: AgentRules, work: { mode?: ExecutionMode | undefined; projectAgent?: Agent | undefined; text: string }): { agent: Agent } {
  return { agent: namedAgent(work.text) ?? (work.mode === 'headless' ? 'codex' : work.projectAgent ?? rules.herdr) }
}
