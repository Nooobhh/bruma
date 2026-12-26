/**
 * 项目自己的配置 `.bruma/project.yml`：项目登记和 boxci 阶段始终独立于自动交付，只有显式填写非空 `delivery` 才启用交付。
 * `name`、`box`、`env`、`stages` 和原来的 `.boxci.yml` 一样写，boxci 直接读这几项、在跑的时候细查。
 */
import { Document, YAMLMap, isMap as isYamlMap, parse, parseDocument } from 'yaml'
import { RulesError, parseAgent, type Agent } from '../../shared/agents.ts'
import { LanesError, parseLanes, type LaneRules } from './lanes.ts'

export const PROJECT_FILE = '.bruma/project.yml'
/** 旧写法：只有交付配置。迁到 project.yml 之前还认它。 */
export const LEGACY_DELIVERY_FILE = '.bruma/delivery.yml'
/** 找交付配置的顺序。 */
export const DELIVERY_FILES = [PROJECT_FILE, LEGACY_DELIVERY_FILE]

export class ProjectError extends Error {}

export interface ProjectFile {
  /** 不写就是仓库目录名。 */
  name?: string
  /** 给研判看的一句话说明。 */
  description: string
  agent?: Agent
  /** boxci 的阶段名。 */
  stages: string[]
  /** 在本机跑的阶段（轻的）；其余上 InstaBox。 */
  local: string[]
  /** 改动判断的规则：一次改动走免检、直通还是完整流程。 */
  lanes: LaneRules
  /** 有效的交付配置；缺失或空值表示只登记项目，不启用自动交付。 */
  delivery?: unknown
}

const KEYS = ['name', 'description', 'agent', 'box', 'env', 'stages', 'local', 'lanes', 'delivery']
const LOCAL_KEYS = ['status', 'integration', 'ci', 'cd']
const isMap = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 读出顶层的键值对；`where` 用在出错的说法里。 */
export function projectRaw(source: string, where = PROJECT_FILE, local = false): Record<string, unknown> {
  let raw: unknown
  try { raw = parse(source) ?? {} } catch (error) { throw new ProjectError(`${where} 不是合法的 YAML：${error instanceof Error ? error.message : error}`) }
  if (!isMap(raw)) throw new ProjectError(`${where} 最外层要是键值对`)
  const keys = local ? [...KEYS, ...LOCAL_KEYS] : KEYS
  const extra = Object.keys(raw).filter(key => !keys.includes(key))
  if (extra.length) throw new ProjectError(`${where} 里不认识 ${extra.join('、')}；能写的有 ${keys.join('、')}`)
  return raw
}

export function parseProjectFile(source: string, where = PROJECT_FILE): ProjectFile {
  return projectFields(projectRaw(source, where), where)
}

export function projectFields(raw: Record<string, unknown>, where: string): ProjectFile {
  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  if (!description) throw new ProjectError(`${where} 要写 description：一句话说明这个项目是什么，中台研判靠它认出需求属于哪个项目`)
  if (raw.name !== undefined && !(typeof raw.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw.name))) throw new ProjectError(`${where} 的 name 只能用字母、数字、点、下划线和连字符`)
  if (raw.stages !== undefined && !isMap(raw.stages)) throw new ProjectError(`${where} 的 stages 要是“阶段名: 命令列表”的键值对`)
  if (raw.delivery !== undefined && raw.delivery !== null && !isMap(raw.delivery)) throw new ProjectError(`${where} 的 delivery 要是键值对`)
  const stages = Object.keys(raw.stages ?? {})
  const local = raw.local === undefined ? [] : Array.isArray(raw.local) ? raw.local : [raw.local]
  const strange = local.filter(stage => typeof stage !== 'string' || !stages.includes(stage))
  if (strange.length) throw new ProjectError(`${where} 的 local 要写 stages 里有的阶段名（${stages.join('、') || '还没有阶段'}），不认识 ${strange.join('、')}`)
  let lanes: LaneRules
  try { lanes = parseLanes(raw.lanes, where) } catch (error) { throw error instanceof LanesError ? new ProjectError(error.message) : error }
  let agent: Agent | undefined
  try { if (raw.agent !== undefined) agent = parseAgent(raw.agent, `${where} 的 agent `) }
  catch (error) { throw error instanceof RulesError ? new ProjectError(error.message) : error }
  return { ...(raw.name ? { name: raw.name as string } : {}), description, ...(agent ? { agent } : {}), stages, local: local as string[], lanes,
    ...(raw.delivery !== undefined && raw.delivery !== null && isMap(raw.delivery) && Object.keys(raw.delivery).length ? { delivery: raw.delivery } : {}) }
}

/**
 * 新写一份 project.yml：`description` 加上旧的 .boxci.yml（整段搬到顶层）和旧的 delivery.yml（放进 delivery），注释照留。
 * 旧文件写错的在这里就报出来，免得搬过去才发现。
 */
export function composeProjectFile(input: { description: string; boxci?: string | undefined; delivery?: string | undefined }, local = false): string {
  const doc = new Document({ description: input.description.trim() })
  const root = doc.contents as unknown as { items: unknown[] }
  if (input.boxci) {
    const boxci = oldProjectMap(input.boxci, '.boxci.yml')
    if (local) doc.set('ci', boxci)
    else for (const pair of boxci?.items ?? []) root.items.push(pair)
  }
  if (input.delivery) {
    const delivery = oldProjectMap(input.delivery, LEGACY_DELIVERY_FILE)
    if (delivery?.items.length) doc.set(local ? 'cd' : 'delivery', delivery)
  }
  const text = doc.toString({ lineWidth: 0 })
  projectRaw(text, PROJECT_FILE, local)
  return text
}

// 仅填缺项：从仅登记或部分配置切到骨架时，保留已有命令和注释。
export function composeDraftProjectFile({ description, integration, project }: {
  description: string; integration: 'ci' | 'cd' | 'full'; project?: string
}): string {
  if (!['ci', 'cd', 'full'].includes(integration)) throw new ProjectError('骨架需要指定 --integration ci、cd 或 full')
  const doc = project ? parseDocument(project) : new Document({})
  if (doc.errors.length) throw new ProjectError(doc.errors[0]!.message)
  doc.set('status', 'draft')
  doc.set('description', description.trim())
  doc.set('integration', integration)
  doc.commentBefore = ' 补全配置并验证后删除 status: draft，交给用户确认启用。'
  const fill = (path: string[], value: unknown, hint: string) => {
    if (doc.getIn(path) != null) return
    const node = doc.createNode(value)
    node.commentBefore = ' ' + hint
    doc.setIn(path, node)
  }
  fill(['lanes', 'critical'], [], '列出必须完整评估的核心路径，如 src/core/**')
  if (integration !== 'cd') {
    for (const key of ['box', 'env', 'stages', 'local']) {
      if (!doc.has(key)) continue
      doc.setIn(['ci', key], doc.get(key, true))
      doc.delete(key)
    }
    fill(['ci', 'stages', 'test'], [], '填项目检查命令；无测试时先做编译、类型或语法检查')
    fill(['ci', 'stages', 'eval'], [], '运行评估目录下的测试，输出 JUnit 到 $OUT/eval.xml')
    fill(['ci', 'check'], ['test'], '普通检查阶段')
    fill(['ci', 'evaluate'], { stage: 'eval', dir: '.bruma/tests', junit: 'eval.xml' }, '按项目测试框架调整评估目录与报告名')
  }
  if (integration !== 'ci' && !doc.has('delivery')) fill(['cd'], { merge: 'squash' }, '核对合并方式，按需填写 publish 和 health')
  return doc.toString({ lineWidth: 0 })
}

// 本机接入选择独立于已保存的命令。切换能力只补缺少的部分，原有阶段、发布和注释留在原处。
export function composeLocalProjectFile(input: {
  description: string
  integration: 'none' | 'full' | 'ci' | 'cd'
  project?: string
  boxci?: string
  delivery?: string
  check?: string
  publish?: string
}): string {
  const doc = input.project ? parseDocument(input.project) : new Document({ description: input.description.trim() })
  if (doc.errors.length) throw new ProjectError(`${PROJECT_FILE} 不是合法的 YAML：${doc.errors[0]!.message}`)
  if (!isYamlMap(doc.contents)) throw new ProjectError(`${PROJECT_FILE} 最外层要是键值对`)
  doc.set('description', input.description.trim())
  doc.set('integration', input.integration)
  const populated = (key: string) => {
    const value = doc.get(key)
    return isYamlMap(value) && value.items.length > 0
  }
  const hasCIStages = populated('ci') || doc.has('stages') || !!input.boxci
  if (['ci', 'full'].includes(input.integration) && !populated('ci') && !doc.has('stages')) {
    const ci = input.boxci && oldProjectMap(input.boxci, '.boxci.yml')
    if (ci && ci.items.length) doc.set('ci', ci)
    else if (input.check?.trim()) doc.set('ci', { stages: { test: [input.check.trim()] }, check: ['test'] })
    else throw new ProjectError('接入 CI 需要有效的 .boxci.yml 或填写检查命令')
  }
  if (['ci', 'full'].includes(input.integration) && input.check?.trim() && hasCIStages) {
    const ci = doc.get('ci')
    if (isYamlMap(ci)) ci.set('check', [input.check.trim()])
    else if (doc.has('stages')) {
      const migrated = new YAMLMap()
      for (const key of ['box', 'env', 'stages', 'local']) {
        const value = doc.get(key)
        if (value !== undefined) migrated.set(key, value)
        doc.delete(key)
      }
      migrated.set('check', [input.check.trim()])
      doc.set('ci', migrated)
    }
  }
  if (['cd', 'full'].includes(input.integration) && !populated('cd') && !populated('delivery')) {
    const cd = input.delivery && oldProjectMap(input.delivery, LEGACY_DELIVERY_FILE)
    if (cd && cd.items.length) doc.set('cd', cd)
    else if (populated('delivery')) doc.set('cd', doc.get('delivery'))
    else if (input.publish?.trim()) doc.set('cd', { publish: input.publish.trim() })
    else throw new ProjectError('接入 CD 需要有效的交付配置或填写发布命令')
    doc.delete('delivery')
  }
  return doc.toString({ lineWidth: 0 })
}

function oldProjectMap(source: string, name: string): YAMLMap | null {
  const parsed = parseDocument(source)
  if (parsed.errors.length) throw new ProjectError(name + ' 不是合法的 YAML：' + parsed.errors[0]!.message)
  if (parsed.contents !== null && !isYamlMap(parsed.contents)) throw new ProjectError(name + ' 最外层要是键值对')
  return parsed.contents as YAMLMap | null
}
