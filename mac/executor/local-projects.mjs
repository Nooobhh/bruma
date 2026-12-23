// 独立执行方和 CLI 共用：只读本机 Git 元数据、主仓库和本机开关，不请求远端。
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { boxciPart, validateConfig } from '../cli/boxci.mjs'
import { projectOf } from '../hooks/sync.mjs'
import { excluded, githubRepo, ownedBy, parseSettings, settingsFile } from '../hooks/settings.mjs'
import { childEnv } from './proxy.ts'
import { repos } from './discover.ts'
import { deliveryOf } from './delivery-config.ts'
import { LEGACY_DELIVERY_FILE, PROJECT_FILE, projectFields, projectRaw } from './project.ts'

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
  const integration = raw.integration ?? (checks ? delivery ? 'full' : 'ci' : delivery ? 'cd' : 'none')
  if (!['none', 'ci', 'cd', 'full'].includes(integration)) throw new Error(where + ' 的 integration 必须是 none、ci、cd 或 full')
  const ciEnabled = integration === 'full' || integration === 'ci'
  const cdEnabled = integration === 'full' || integration === 'cd'
  if (ciEnabled && !checks) throw new Error('接入 CI 需要有效的检查配置')
  if (cdEnabled && !delivery) throw new Error('接入 CD 需要有效的交付配置')
  return { ...project, ci: ciEnabled ? checks : undefined, cd: cdEnabled ? delivery : undefined,
    configuredCI: !!checks, configuredCD: !!delivery, configuredCheck: checks?.check ?? [], integration }
}

export async function inspect(dir) {
  const folder = present(join(dir, '.bruma'), true)
  const active = present(join(dir, PROJECT_FILE)), inactive = present(join(dir, disabled))
  if (active && inactive) throw new Error(`${PROJECT_FILE} 和 ${disabled} 同时存在，请先备份并只保留一份`)
  // 共享审查说明随代码提交，登记和迁移都只处理本机文件。
  const tracked = (await git(dir, ['ls-files', '-z', '--', '.bruma'])).split('\0').filter(path => path && path !== '.bruma/review.md')
  const other = tracked.filter(path => path !== PROJECT_FILE && path !== LEGACY_DELIVERY_FILE)
  if (other.length) throw new Error(`.bruma/ 还有其他已跟踪文件（${other.join('、')}），请先备份并人工处理`)
  const file = active ? PROJECT_FILE : inactive ? disabled : undefined
  const source = file && readFileSync(join(dir, file), 'utf8')
  const config = file && localConfig(source, file)
  const revision = file && createHash('sha256').update(source).digest('hex')
  return { folder, file, config, tracked, revision, source }
}

export async function checkIgnored(dir) {
  if (!await git(dir, ['check-ignore', '--no-index', '--', '.bruma'], 1)) {
    throw new Error('Git 没有忽略整个 .bruma/，请检查 core.excludesFile 和 .gitignore 反选规则，再运行 project register')
  }
}

export async function canRegister(dir, settings) {
  const mine = parseSettings(settings)
  return ownedBy(await git(dir, ['remote', 'get-url', 'origin'], 2), mine.owners)
}

// 只给常驻发现范围外的手动登记留路径。每个路径一份，互不覆盖。
const pathDirectory = settingsPath => join(dirname(settingsPath), 'project-paths')
export const projectPathFile = (settingsPath, dir) => join(pathDirectory(settingsPath), createHash('sha256').update(dir).digest('hex'))
function savedPaths(settingsPath) {
  const folder = pathDirectory(settingsPath)
  if (!present(folder, true)) return []
  const paths = []
  for (const name of readdirSync(folder)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue
    const file = join(folder, name)
    try {
      if (!present(file)) continue
      const path = readFileSync(file, 'utf8')
      if (isAbsolute(path) && file === projectPathFile(settingsPath, path)) paths.push(path)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  return paths
}

async function identity(dir, mine, explicit) {
  const origin = await git(dir, ['remote', 'get-url', 'origin'], 2)
  const project = projectOf(dir, mine, origin)
  const repo = githubRepo(origin)
  if (!explicit && !(project && repo)) return
  const head = await git(dir, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], 1)
  const defaultBranch = head.match(/^refs\/remotes\/origin\/(.+)$/)?.[1] ?? null
  return { name: project?.name ?? basename(dir), path: dir, repo, defaultBranch,
    deliveryEligible: !!repo && ownedBy(origin, mine.owners) }
}

function conflicts(items) {
  const seen = new Map()
  for (const item of items) {
    if (!item.deliveryEligible) continue
    const previous = seen.get(item.repo)
    if (previous) item.deliveryError = previous.deliveryError = `仓库 ${item.repo} 重复，请在 exclude 中排除多余副本：${previous.path}、${item.path}`
    else seen.set(item.repo, item)
  }
  return items
}

// 定时发现只看项目根下两层和显式登记的主仓库。额外候选只在登记时传入。
export async function candidates(settings, settingsPath = settingsFile(homedir()), selected) {
  const mine = parseSettings(settings)
  const dirs = present(mine.projects, true) ? repos(mine.projects, { strict: true, skip: dir => excluded(dir, mine) }) : []
  const extra = new Set(savedPaths(settingsPath))
  if (selected) extra.add(selected)
  const found = []
  for (const dir of new Set([...dirs, ...extra])) {
    if (excluded(dir, mine)) continue
    try {
      if (!present(join(dir, '.git'), true) || realpathSync(dir) !== dir) continue
      const item = await identity(dir, mine, extra.has(dir))
      if (item) found.push({ ...item, needsPath: !dirs.includes(dir) || !item.deliveryEligible })
    } catch (error) { found.push({ name: basename(dir), path: dir, error: error.message }) }
  }
  return conflicts(found)
}

export function checkTracking({ tracked }) {
  if (tracked.length) throw new Error(`${tracked.join('、')} 已被 Git 跟踪，请核对后用 project migrate --untrack`)
}

async function checked(item) {
  const result = await inspect(item.path)
  checkTracking(result)
  if (result.file) await checkIgnored(item.path)
  if (result.file === PROJECT_FILE && (result.config.ci || result.config.cd) && !item.deliveryEligible) throw new Error('接入 CI/CD 需要 origin 属于允许的 GitHub owner')
  return result
}

// 队列里不保存配置，每次准入重查归属、冲突、登记和配置。不要把命令和 env 写入心跳。
export async function admission(settings, path, settingsPath) {
  const item = (await candidates(settings, settingsPath)).find(p => p.path === path)
  if (!item) throw new Error('不在本机发现范围')
  if (item.deliveryError) throw new Error(item.deliveryError)
  const { file, config, revision } = await checked(item)
  if (file !== PROJECT_FILE) throw new Error('项目未登记或已注销')
  if (!config.ci && !config.cd) throw new Error('项目仅登记，未配置 CI/CD')
  return { ...item, config, revision }
}

export function projectInfo(item, { file, config, revision }) {
  const registered = file === PROJECT_FILE
  return { ...item, revision, name: config?.name ?? item.name, description: config?.description, agent: config?.agent,
    state: registered ? 'registered' : file ? 'disabled' : 'unregistered', registered, disabled: file === disabled,
    ci: registered && !item.deliveryError && !!item.deliveryEligible && !!config.ci, cd: registered && !item.deliveryError && !!item.deliveryEligible && !!config.cd, runnable: registered && !item.deliveryError && !!item.deliveryEligible && !!config.ci?.check.length,
    cdRunnable: registered && !item.deliveryError && !!item.deliveryEligible && !!config.cd && (!config.ci || !!(config.ci.check.length && config.ci.evaluate)),
    integration: config?.integration ?? 'none', configuredCI: !!config?.configuredCI, configuredCD: !!config?.configuredCD,
    checkStages: config?.configuredCheck ?? [], stages: config?.stages ?? [],
    hasBoxci: lstatSync(join(item.path, '.boxci.yml'), { throwIfNoEntry: false })?.isFile() ?? false,
    hasDelivery: lstatSync(join(item.path, LEGACY_DELIVERY_FILE), { throwIfNoEntry: false })?.isFile() ?? false }
}

export async function discoverLocal(settings, { stages = false, settingsPath } = {}) {
  const projects = [], problems = []
  for (const item of await candidates(settings, settingsPath)) {
    if (item.deliveryError) { problems.push({ ...item, registered: false, error: item.deliveryError }); continue }
    try {
      const state = await checked(item)
      const project = projectInfo(item, state)
      if (stages && project.registered) Object.assign(project, { stages: state.config.stages, local: state.config.local })
      projects.push(project)
    } catch (error) { problems.push({ ...item, registered: false, error: error.message }) }
  }
  return { projects, problems }
}

// 手动扫描异步遍历本机卷，避免阻塞常驻心跳。权限不足时保留其他目录的结果。
async function gitDirectories(roots, mine) {
  const prune = ['.Trash', '.Trashes', '.cache', '.npm', 'node_modules', '.worktrees', '.runtime', 'Caches']
  const args = [...(process.platform === 'darwin' ? ['-x'] : []), ...roots, '(']
  for (const path of ['/System', '/dev', '/private/var/vm', ...mine.exclude]) args.push('-path', path, '-o')
  for (const name of prune) args.push('-name', name, '-o')
  args.push('-false', ')')
  args.push('-prune', '-o', '-name', '.git', '-print0', '-prune')
  let output, warning
  try {
    const { stdout } = await run('/usr/bin/find', args, { env: childEnv(true), timeout: 120000, maxBuffer: 32 << 20, encoding: 'utf8' })
    output = stdout
  } catch (error) {
    if (error.code !== 1) throw new Error(error.killed ? '扫描超时' : '无法扫描本机 Git 仓库')
    output = error.stdout ?? ''
    warning = '部分目录无法读取，扫描结果可能不完整'
  }
  return { dirs: output.split('\0').filter(Boolean).map(dirname), warning }
}

export async function scanProjects(settings, settingsPath = settingsFile(homedir()), { roots } = {}) {
  const mine = parseSettings(settings)
  const volumes = process.platform === 'darwin' && present('/Volumes', true)
    ? readdirSync('/Volumes', { withFileTypes: true }).filter(volume => volume.isDirectory()).map(volume => join('/Volumes', volume.name))
    : []
  const search = roots ?? (process.platform === 'darwin' ? ['/', ...volumes] : [homedir(), mine.projects])
  const { dirs, warning } = await gitDirectories(search, mine)
  const queue = [...new Set([...dirs, ...savedPaths(settingsPath)])]
  const found = [], seen = new Set()
  async function next() {
    while (queue.length) {
      let dir = queue.pop()
      if (excluded(dir, mine)) continue
      try {
        const marker = lstatSync(join(dir, '.git'), { throwIfNoEntry: false })
        if (!marker || marker.isSymbolicLink()) continue
        dir = marker.isDirectory() ? realpathSync(dir) : await projectRoot(dir)
        if (excluded(dir, mine) || seen.has(dir)) continue
        seen.add(dir)
        const item = await identity(dir, mine, true)
        const state = await inspect(dir)
        checkTracking(state)
        found.push(projectInfo(item, state))
      } catch (error) { found.push({ name: basename(dir), path: dir, error: error.message }) }
    }
  }
  await Promise.all(Array.from({ length: 4 }, next))
  return { projects: conflicts(found).sort((a, b) => a.path.localeCompare(b.path)), warning }
}
