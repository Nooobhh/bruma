/** 真的判断器：调 Jev。它只回答带概率的是非题和选择题，问题的写法是拿样例消息试过的那一套。 */
import type { JevConfig } from '../../shared/jev-config.ts'
import type { ExecutionMode } from '../core/index.ts'
import type { Judge, Judgement } from './assessor.ts'
import type { Project } from './projects.ts'

/** 判断器“无具体项目”的选项名；项目登记表里不能有同名项目。 */
const NO_PROJECT = 'none'
const MODES: Record<string, ExecutionMode> = { interactive: 'herdr', oneshot: 'headless' }
const TIMEOUT_MS = 15_000

function questions(projects: readonly Project[]) {
  return {
    work: {
      type: 'noul',
      instructions: '这条消息是否在要求执行一件具体的工作（开发、修复、排查、调研、发布、整理等）。闲聊、单纯告知情况、表达看法、没有明确要做的假设性想法，都不算。',
    },
    project: {
      type: 'choice',
      instructions: '这条消息涉及哪个项目。',
      criteria: { ...Object.fromEntries(projects.map(project => [project.name, project.description])), [NO_PROJECT]: '不属于以上任何项目，或与具体项目无关' },
    },
    mode: {
      type: 'choice',
      instructions: '如果要执行，这件事适合哪种方式。',
      criteria: {
        interactive: '需要多轮来回、边做边确认：新功能、重新设计、重构、原因不明的问题、方向还没定的事',
        oneshot: '目标明确，一轮可以做完并自行验证：改一处配置或文案、升级依赖、修一个已知错误、跑一次检查、整理一份资料',
      },
    },
  }
}

interface NoulAnswer { noul?: unknown }
interface ChoiceAnswer { probabilities?: Record<string, number>; choice?: string; confidence?: number }
function noul(answer: NoulAnswer | undefined): { value: boolean; p: number } {
  const yes = Number(answer?.noul)
  if (!Number.isFinite(yes)) throw new Error('Jev 的回答里没有是非题的概率')
  return { value: yes >= 0.5, p: Math.max(yes, 1 - yes) }
}
function choice(answer: ChoiceAnswer | undefined): { value: string; p: number } {
  const best = Object.entries(answer?.probabilities ?? {}).sort((a, b) => b[1] - a[1])[0]
  if (best) return { value: best[0], p: Number(best[1]) }
  if (typeof answer?.choice !== 'string') throw new Error('Jev 的回答里没有选择题的选项')
  return { value: answer.choice, p: Number(answer.confidence ?? 0) }
}

/** `send` 默认是全局的 fetch，测试时换成假的。 */
export function jevJudge(config: JevConfig, send: typeof fetch = fetch): Judge {
  return async ({ text, projects }): Promise<Judgement> => {
    if (projects.some(project => project.name === NO_PROJECT)) throw new Error(`项目登记表里不能有叫 ${NO_PROJECT} 的项目`)
    const response = await send(config.baseUrl + config.path, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: config.model, state: `来源：Alma 主对话\n消息：${text}`, questions: questions(projects) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`Jev 返回 HTTP ${response.status}：${(await response.text()).slice(0, 200)}`)
    const { answers } = await response.json() as { answers?: { work?: NoulAnswer; project?: ChoiceAnswer; mode?: ChoiceAnswer } }
    const project = choice(answers?.project), mode = choice(answers?.mode)
    const how = MODES[mode.value]
    if (!how) throw new Error(`Jev 给了没见过的执行方式：${mode.value}`)
    return { work: noul(answers?.work), project: { value: project.value === NO_PROJECT ? null : project.value, p: project.p }, mode: { value: how, p: mode.p } }
  }
}
