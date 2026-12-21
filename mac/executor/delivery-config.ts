import { parse } from 'yaml'
import { LEGACY_DELIVERY_FILE, PROJECT_FILE, ProjectError, parseProjectFile } from './project.ts'

// 只解析配置，独立发现不加载交付引擎。
export interface DeliveryConfig {
  /** 审查要点文件，在 main 上。 */
  review?: string
  /** 检查时 `boxci run` 的阶段；不写就不检查。 */
  check: string[]
  merge: 'squash' | 'merge' | 'rebase'
  /** 合并后在 Mac 上、在合并后的代码里跑的发布命令；拿得到 `BRUMA_COMMIT`（切了版本就是版本提交）。 */
  publish?: string
  /** 读线上版本的命令，输出 JSON，含 version。 */
  health?: string
  /** 切版本时改版本号文件的命令（版本号不只记在 package.json 里的项目）；拿得到 `BRUMA_VERSION`。 */
  version?: string
  evaluate?: { stage: string; dir: string; junit: string; examples: string[] }
  /** 发布后最多等多少秒线上版本对上。 */
  wait: number
}
export class DeliveryError extends Error {}

export function deliveryOf(raw: unknown, where: string): DeliveryConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new DeliveryError(`${where} 最外层要是键值对`)
  const { review, check, merge, publish, health, wait, version, evaluate, ...extra } = raw as Record<string, unknown>
  if (Object.keys(extra).length) throw new DeliveryError(`${where} 里不认识 ${Object.keys(extra).join('、')}`)
  const text = (value: unknown, name: string) => {
    if (value === undefined) return undefined
    if (typeof value !== 'string' || !value.trim()) throw new DeliveryError(`${where} 的 ${name} 要写成一段文字`)
    return value.trim()
  }
  const stages = check === undefined ? [] : Array.isArray(check) ? check : [check]
  if (stages.some(stage => typeof stage !== 'string' || !/^[\w.-]+$/.test(stage))) throw new DeliveryError(`${where} 的 check 要写 boxci 的阶段名`)
  const how = merge ?? 'squash'
  if (how !== 'squash' && how !== 'merge' && how !== 'rebase') throw new DeliveryError(`${where} 的 merge 只能是 squash、merge、rebase`)
  const seconds = wait ?? 120
  if (typeof seconds !== 'number' || seconds <= 0) throw new DeliveryError(`${where} 的 wait 要写秒数`)
  const config: DeliveryConfig = { check: stages as string[], merge: how, wait: seconds }
  if (evaluate !== undefined) {
    if (!evaluate || typeof evaluate !== 'object' || Array.isArray(evaluate)) throw new DeliveryError('evaluate must be a mapping')
    const value = evaluate as Record<string, unknown>
    const stage = text(value.stage, 'evaluate.stage'), dir = text(value.dir, 'evaluate.dir')
    const junit = text(value.junit, 'evaluate.junit')
    if (!stage || !dir || !junit || Object.keys(value).some(key => !['stage', 'dir', 'junit', 'examples'].includes(key))) throw new DeliveryError('evaluate needs stage, dir, junit, and optional examples')
    const normalizedDir = dir.replace(/\\/g, '/')
    if (normalizedDir.startsWith('/') || normalizedDir.split('/').some(part => part === '..') || normalizedDir.split('/').includes('')) throw new DeliveryError('evaluate.dir must be a safe project-relative directory')
    const configuredJUnit = junit.replace(/\\/g, '/')
    const normalizedJUnit = configuredJUnit.startsWith('$OUT/') ? configuredJUnit : '$OUT/' + configuredJUnit.replace(/^\/+/, '')
    if (normalizedJUnit.split('/').some(part => part === '..') || normalizedJUnit === '$OUT/' || normalizedJUnit.split('/').includes('')) throw new DeliveryError('evaluate.junit must point to a file under $OUT')
    if (value.examples !== undefined && (!Array.isArray(value.examples) || value.examples.some(item => typeof item !== 'string' || item.startsWith('/') || item.split('/').includes('..')))) throw new DeliveryError('evaluate.examples must be safe project-relative paths')
    config.evaluate = { stage, dir: normalizedDir.replace(/\/+$/g, ''), junit: normalizedJUnit, examples: (value.examples ?? []) as string[] }
  }
  const points = text(review, 'review'); if (points) config.review = points
  const ship = text(publish, 'publish'); if (ship) config.publish = ship
  const live = text(health, 'health'); if (live) config.health = live
  const bump = text(version, 'version'); if (bump) config.version = bump
  return config
}

/** 按文件是哪一种取出交付配置。project.yml 里 check 写的阶段要在 stages 里有。 */
export function deliveryFrom(path: string, source: string): DeliveryConfig {
  if (path !== PROJECT_FILE) return parseDeliveryConfig(source)
  let project
  try { project = parseProjectFile(source) } catch (error) { throw error instanceof ProjectError ? new DeliveryError(error.message) : error }
  if (!project.delivery) throw new DeliveryError(`${PROJECT_FILE} 没有启用自动交付：不应调用交付流程`)
  const config = deliveryOf(project.delivery, `${PROJECT_FILE} 的 delivery`)
  const missing = config.check.filter(stage => !project.stages.includes(stage))
  if (missing.length) throw new DeliveryError(`${PROJECT_FILE} 的 delivery.check 写了 ${missing.join('、')}，stages 里没有这个阶段`)
  if (config.evaluate && !project.stages.includes(config.evaluate.stage)) throw new DeliveryError(`${PROJECT_FILE} 的 delivery.evaluate.stage 写了 ${config.evaluate.stage}，stages 里没有这个阶段`)
  return config
}

/** 旧的 delivery.yml；没有这个文件（undefined）时只审查和合并。 */
export function parseDeliveryConfig(source: string | undefined): DeliveryConfig {
  return deliveryOf((source ? parse(source) : {}) ?? {}, LEGACY_DELIVERY_FILE)
}
