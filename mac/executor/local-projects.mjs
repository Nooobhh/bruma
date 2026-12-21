// 独立执行方和 CLI 共用：只读本机 Git 元数据、主仓库和本机开关，不请求远端。
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { boxciPart, validateConfig } from '../cli/boxci.mjs'
import { projectOf } from '../hooks/sync.mjs'
import { excluded, githubRepo, parseSettings } from '../hooks/settings.mjs'
import { childEnv } from './proxy.ts'
import { repos } from './discover.ts'
import { deliveryOf } from './delivery-config.ts'
import { PROJECT_FILE, projectFields, projectRaw } from './project.ts'

export const disabled = `${PROJECT_FILE}.disabled`
const run = promisify(execFile)
export async function git(dir, args, missing) {
  const env = childEnv(true)
  env.GIT_ALLOW_PROTOCOL = '' // 部分克隆缺对象也不能隐式向远端取。
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[key]
  try {
    const { stdout } = await run('git', ['-C', dir, '-c', 'core.fsmonitor=false', ...args], { env, timeout: 5000 })
    return stdout.replace(/\n$/, '')
  } catch (error) {
    if (missing !== undefined && error.code === missing) return ''
    throw new Error(`${dir}：git ${args[0]} 失败，请核对仓库和权限`)
  }
}

export async function projectRoot(cwd) {
  const common = realpathSync(await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
  if (basename(common) !== '.git') throw new Error('无法定位主仓库的 .git 目录')
  return dirname(common)
}

// 不跟随软链，包括目标不存在的软链；只有确实没有文件才是未登记。
export function present(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error(`${path} 不是普通${directory ? '目录' : '文件'}，请先核对`)
  return true
}

export const switchFile = settingsPath => join(dirname(settingsPath), 'worker.json')
export function readWorker(settingsPath) {
  const file = switchFile(settingsPath)
  if (!present(file)) return true
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof data?.enabled !== 'boolean' || Object.keys(data).length !== 1) throw new Error()
    return data.enabled
  } catch { throw new Error(`开关配置损坏，请修复 ${file} 的 enabled 布尔值`) }
}

export const disabledReason = '手动 ship 执行器未接入，请查看常驻 CI 任务'
export function cicd(settingsPath) {
  try {
    const enabled = readWorker(settingsPath)
    return { enabled, runnable: enabled, cdRunnable: enabled, reason: enabled ? '按项目配置运行 CI/CD' : '总开关关闭' }
  } catch (error) { return { enabled: false, runnable: false, reason: error.message, error: error.message } }
}

// 旧格式按能力分别兼容，不能让两套配置互相遮盖。只复用校验器，绝不装配执行引擎。
export function localConfig(text, where = PROJECT_FILE) {
  const raw = projectRaw(text, where, true)
  const oldCI = ['box', 'env', 'stages', 'local'].some(key => key in raw)
  if ('ci' in raw && oldCI) throw new Error(`${where} 不能同时写 ci 和顶层 box/env/stages/local`)
  if ('cd' in raw && 'delivery' in raw) throw new Error(`${where} 不能同时写 cd 和 delivery`)
  const ci = oldCI ? boxciPart(raw) : raw.ci
  const cd = raw.cd ?? raw.delivery
  const configured = value => value != null && !(typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length)
  const checks = configured(ci) ? validateConfig(boxciPart(raw), `${where} 的 ci`) : undefined
  const delivery = configured(cd) ? deliveryOf(cd, `${where} 的 cd`) : undefined
  if (checks) {
    for (const key of ['check', 'evaluate']) {
      if (ci[key] !== undefined && cd?.[key] !== undefined) throw new Error(`${where} 不能重复指定 ci 和 cd 的 ${key}`)
    }
    const plan = deliveryOf({ check: ci.check ?? cd?.check, evaluate: ci.evaluate ?? cd?.evaluate }, `${where} 的 ci`)
    checks.check = plan.check.length ? plan.check : Object.hasOwn(checks.stages, 'test') && plan.evaluate?.stage !== 'test' ? ['test'] : []
    checks.evaluate = plan.evaluate
    if (delivery) delivery.check = checks.check
  }
  const project = projectFields({ ...raw, stages: checks?.stages, local: checks?.local, delivery: cd }, where)
  const plan = checks ?? delivery
  const required = [...(plan?.check ?? []), ...(plan?.evaluate ? [plan.evaluate.stage] : [])]
  for (const stage of required) if (!project.stages.includes(stage)) throw new Error(`${where} 引用了不存在的 ci 阶段 ${stage}`)
  if (plan?.check.includes(plan.evaluate?.stage)) throw new Error('检查和评估不能用同一个阶段')
  return { ...project, ci: checks, cd: delivery }
}

export async function inspect(dir) {
  const folder = present(join(dir, '.bruma'), true)
  const active = present(join(dir, PROJECT_FILE)), inactive = present(join(dir, disabled))
  if (active && inactive) throw new Error(`${PROJECT_FILE} 和 ${disabled} 同时存在，请先备份并只保留一份`)
  const tracked = (await git(dir, ['ls-files', '-z', '--', '.bruma'])).split('\0').filter(Boolean)
  const file = active ? PROJECT_FILE : inactive ? disabled : undefined
  const source = file && readFileSync(join(dir, file), 'utf8')
  const config = file && localConfig(source, file)
  const revision = file && createHash('sha256').update(source).digest('hex')
  return { folder, file, config, tracked, revision }
}

export async function checkIgnored(dir) {
  // 目录本身必须被忽略，只忽略 project.yml 或 .bruma/* 仍可被子规则反选。
  if (!await git(dir, ['check-ignore', '--no-index', '--', '.bruma'], 1)) {
    throw new Error('Git 没有忽略整个 .bruma/，请检查 core.excludesFile 和 .gitignore 反选规则，再运行 project register')
  }
}

async function identity(dir, mine) {
  const origin = await git(dir, ['remote', 'get-url', 'origin'], 2)
  const project = projectOf(dir, mine, origin)
  if (!project) return
  const repo = githubRepo(origin)
  if (!repo) return
  const head = await git(dir, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], 1)
  const defaultBranch = head.match(/^refs\/remotes\/origin\/(.+)$/)?.[1] ?? null
  return { ...project, repo, defaultBranch }
}

// 先确定候选集合再读配置。登记也从此集合选择，不能登记到常驻发现扫不到的位置。
export async function candidates(settings) {
  const mine = parseSettings(settings)
  const found = []
  for (const dir of repos(mine.projects, { strict: true, skip: dir => excluded(dir, mine) })) {
    try {
      if (!present(join(dir, '.git'), true)) continue
      const item = await identity(dir, mine)
      if (item) found.push(item)
    } catch (error) { found.push({ name: basename(dir), path: dir, error: error.message }) }
  }
  const seen = new Map()
  for (const item of found) {
    if (!item.repo) continue
    const previous = seen.get(item.repo)
    if (previous) item.error = previous.error = `仓库 ${item.repo} 重复，请在 exclude 中排除多余副本：${previous.path}、${item.path}`
    else seen.set(item.repo, item)
  }
  return found
}

async function checked(item) {
  if (item.error) throw new Error(item.error)
  const result = await inspect(item.path)
  if (result.tracked.length) throw new Error('.bruma/ 已被 Git 跟踪，请核对后用 project migrate --untrack')
  if (result.file) await checkIgnored(item.path)
  return result
}

// 队列里不保存配置，每次准入重查归属、冲突、登记和配置。不要把命令和 env 写入心跳。
export async function admission(settings, path) {
  const item = (await candidates(settings)).find(p => p.path === path)
  if (!item) throw new Error('不在本机发现范围')
  const { file, config, revision } = await checked(item)
  if (file !== PROJECT_FILE) throw new Error('项目未登记或已注销')
  if (!config.ci && !config.cd) throw new Error('项目仅登记，未配置 CI/CD')
  return { ...item, config, revision }
}

export async function discoverLocal(settings, { stages = false } = {}) {
  const projects = [], problems = []
  for (const item of await candidates(settings)) {
    try {
      const { file, config, revision } = await checked(item)
      const registered = file === PROJECT_FILE
      projects.push({ ...item, revision, name: config?.name ?? item.name, description: config?.description, agent: config?.agent,
        ...(stages && registered ? { stages: config.stages, local: config.local } : {}),
        state: registered ? 'registered' : file ? 'disabled' : 'unregistered', registered,
        ci: registered && !!config.ci, cd: registered && !!config.cd, runnable: registered && !!config.ci?.check.length,
        cdRunnable: registered && !!config.cd && (!config.ci || !!(config.ci.check.length && config.ci.evaluate)) })
    } catch (error) { problems.push({ ...item, registered: false, error: error.message }) }
  }
  return { projects, problems }
}
