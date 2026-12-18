/** 中台的配置文件：你的身份、项目登记表、数据库放哪、听哪个端口、用哪个判断器。 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import type { ActorRef, ExecutionMode } from '../core/index.ts'
import { ALMA } from './alma.ts'
import type { Judge } from './assessor.ts'
import { DEFAULT_MODEL } from './llm.ts'
import { parseAlertSources, type AlertSources } from './alerts.ts'
import type { Project } from './projects.ts'
import { RulesError, parseAgent } from '../../shared/agents.ts'
import { parseAgentRules, type AgentRules } from './agents.ts'

export const DEFAULT_CONFIG_FILE = join(homedir(), '.config', 'bruma', 'hub.yml')
export const DEFAULT_PORT = 4517
const DEFAULT_DB = join(homedir(), '.local', 'share', 'bruma', 'hub.db')

/** 联调用的固定答案：什么都接，项目和执行方式照写的来，不做任何判断。 */
export type FixedAnswer = { project: string | null; mode: ExecutionMode }
/** `judge` 不写（或写 jev）是 Jev 初筛、再交给大模型判断，`model` 换大模型；写成固定答案只用于联调。 */
export type JudgeChoice = { model: string } | FixedAnswer
/**
 * `notify` 写 alma 时，待决定和结果会让 Alma 在主对话里说给你听；写 apprise 时经收件服务交给 apprise 发（飞书群）；
 * 写 none 就只排在发件箱里、没人发。
 */
export interface HubConfig { owner: ActorRef; projects: Project[]; port: number; db: string; judge: JudgeChoice; notify: 'alma' | 'apprise' | 'none'; agents: AgentRules
  /** 告警的来源表：收哪些来源的告警、哪些告警项开单归哪个项目；不写就不收告警。 */
  alerts: AlertSources
  /** 待决定等你多少分钟：带默认的到点按默认继续，没带的到点提醒；不写是 180。 */
  wait: number }

export class ConfigError extends Error {}
const home = (path: string) => path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path
const text = (value: unknown, where: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw new ConfigError(`配置有误：${where} 要写成一段文字`)
  return value.trim()
}

/** 规则写错时换成配置错误，说法统一。 */
function rules<T>(read: () => T): T {
  try { return read() } catch (error) { throw error instanceof RulesError ? new ConfigError(`配置有误：${error.message}`) : error }
}

/** 告警来源表写错时换成配置错误，说法统一。 */
function alertSources(raw: unknown): AlertSources {
  try { return parseAlertSources(raw) } catch (error) { throw new ConfigError(`配置有误：${error instanceof Error ? error.message : error}`) }
}

export function parseHubConfig(source: string): HubConfig {
  const raw = (parse(source) ?? {}) as Record<string, unknown>
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError('配置有误：最外层要是键值对')
  const list = raw.projects ?? []
  if (!Array.isArray(list)) throw new ConfigError('配置有误：projects 要是一个列表')
  const projects = list.map((item: Record<string, unknown>, index): Project => {
    const where = `projects 第 ${index + 1} 项`
    if (!item || typeof item !== 'object') throw new ConfigError(`配置有误：${where} 要是键值对`)
    return { name: text(item.name, `${where}的 name`), description: text(item.description, `${where}的 description`), host: text(item.host, `${where}的 host`),
      path: home(text(item.path, `${where}的 path`)), ...(item.repo === undefined ? {} : { repo: text(item.repo, `${where}的 repo`) }),
      ...(item.agent === undefined ? {} : { agent: rules(() => parseAgent(item.agent, `${where}的 agent `)) }), ...(item.delivery === true ? { delivery: true } : {}) }
  })
  const names = projects.map(project => project.name)
  const repeated = names.find((name, index) => names.indexOf(name) !== index)
  if (repeated) throw new ConfigError(`配置有误：项目 ${repeated} 登记了两次`)
  const port = raw.port ?? DEFAULT_PORT
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError('配置有误：port 要是 1 到 65535 的整数')
  let judge: JudgeChoice = { model: DEFAULT_MODEL }
  if (raw.judge !== undefined && raw.judge !== 'jev') {
    const given = raw.judge as Record<string, unknown>
    if (given && typeof given === 'object' && given.mode === undefined && given.model !== undefined) judge = { model: text(given.model, 'judge 的 model') }
    else if (!given || typeof given !== 'object' || (given.mode !== 'herdr' && given.mode !== 'headless')) {
      throw new ConfigError('配置有误：judge 要么不写（Jev 初筛后交给默认的大模型），要么写 { model: <模型名> }；联调时写成固定答案 { project: <项目名或留空>, mode: herdr 或 headless }')
    } else {
      const project = given.project == null ? null : text(given.project, 'judge 的 project')
      if (project && !names.includes(project)) throw new ConfigError(`配置有误：judge 的 project ${project} 不在项目登记表里`)
      judge = { project, mode: given.mode }
    }
  }
  const wait = raw.wait ?? 180
  if (typeof wait !== 'number' || !(wait > 0)) throw new ConfigError('配置有误：wait 是待决定等你的分钟数，要是正数')
  const notify = raw.notify ?? 'none'
  if (notify !== 'alma' && notify !== 'apprise' && notify !== 'none') throw new ConfigError('配置有误：notify 只能写 alma、apprise 或 none')
  return { owner: { source: ALMA, id: text(raw.owner, 'owner') }, projects, port, db: home(typeof raw.db === 'string' ? raw.db : DEFAULT_DB), judge, notify,
    agents: rules(() => parseAgentRules(raw.agents)), wait, alerts: alertSources(raw.alerts) }
}
export function loadHubConfig(file = DEFAULT_CONFIG_FILE): HubConfig {
  let source: string
  try { source = readFileSync(file, 'utf8') }
  catch { throw new ConfigError(`读不到配置文件 ${file}。写法见 README 的“中台常驻运行”一节`) }
  return parseHubConfig(source)
}
/** 固定答案的判断器：什么都接，项目和执行方式照配置里写的。只用于联调。 */
export function fixedJudge(fixed: FixedAnswer): Judge {
  return async () => ({ work: { value: true, p: 1 }, project: { value: fixed.project, p: 1 }, mode: { value: fixed.mode, p: 1 } })
}
