import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { childEnv } from '../executor/proxy.ts'
import { randomUUID } from 'node:crypto'
import { appendFileSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { settingsFile } from '../hooks/settings.mjs'
import { dirname, isAbsolute, join } from 'node:path'
import { candidates, checked, configHint, checkIgnored, checkTracking, disabled, git, inspect, localConfig, present, projectInfo, projectRoot, readWorker, rememberProject, switchFile } from '../executor/local-projects.mjs'
import { approveProjectConfig, clearApprovedConfig, readApprovedConfig } from '../executor/config-approval.mjs'
import { composeDraftProjectFile, LEGACY_DELIVERY_FILE, PROJECT_FILE, composeLocalProjectFile, composeProjectFile } from '../executor/project.ts'

export function setWorkerEnabled(enabled, settingsPath) {
  const file = switchFile(settingsPath)
  readWorker(settingsPath) // 损坏要先人工核对，不覆盖。
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  writeFileSync(temp, `${JSON.stringify({ enabled }, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  try { renameSync(temp, file) } catch (error) { unlinkSync(temp); throw error }
}

export async function ensureIgnored(entries) {
  const configured = await git(homedir(), ['config', '--global', '--path', '--get', 'core.excludesFile'], 1)
  const file = configured || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git/ignore')
  if (!isAbsolute(file)) throw new Error('请将 core.excludesFile 设为绝对路径')
  let old = ''
  try { old = readFileSync(file, 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error }
  const lines = old.split(/\r?\n/)
  const missing = entries.filter(entry => !lines.includes(entry))
  if (!missing.length) return []
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${old && !old.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`)
  return [`git 全局忽略加了 ${missing.join('、')}（${file}）`]
}

const create = (path, data) => writeFileSync(path, data, { flag: 'wx', mode: 0o600 })
const integrationName = integration => integration === 'full' ? 'CI 和 CD' : integration === 'none' ? '仅登记' : integration.toUpperCase()
function validateIntegration(config, integration) {
  if ((integration === 'full' || integration === 'ci') && !config.ci?.check.length) throw new Error('CI 配置没有有效的检查阶段')
  if ((integration === 'full' || integration === 'ci') && !config.ci?.evaluate) throw new Error('接入 CI 需要配置评估阶段（ci.evaluate）')
  if ((integration === 'full' || integration === 'cd') && !config.cd) throw new Error('CD 配置为空')
}
// rename 会覆盖目标。先排他创建硬链接；中断留下双份时下次明确报冲突。
function move(from, to) {
  linkSync(from, to)
  unlinkSync(from)
}

async function migrate(root, state, { description, untrack }) {
  const { file, tracked } = state
  if (file === disabled) throw new Error(`已注销，请先核对并恢复 ${disabled}`)
  if (tracked.length && !untrack) throw new Error(`已跟踪 ${tracked.join('、')}，请核对后显式加 --untrack`)
  if (file && !tracked.includes(file)) throw new Error(`${PROJECT_FILE} 已存在，不覆盖；旧顶层格式可直接使用`)
  const sources = new Map()
  for (const name of file ? [file, ...tracked.filter(path => path !== file)] : [LEGACY_DELIVERY_FILE]) {
    if (present(join(root, name))) sources.set(name, readFileSync(join(root, name)))
  }
  if (!sources.size || tracked.some(path => !sources.has(path))) throw new Error('没有可迁移的旧配置或已跟踪文件缺失，请核对工作区')
  if (tracked.length && await git(root, ['diff', '--cached', '--name-only', '--', ...tracked])) throw new Error('旧配置有暂存改动，请先处理，未改索引')
  let text
  if (!file) {
    if (!description?.trim()) throw new Error('从旧文件迁移需要 --description')
    const delivery = sources.get(LEGACY_DELIVERY_FILE).toString()
    text = composeProjectFile({ description, delivery }, true)
    if (!localConfig(text).cd) throw new Error('旧配置为空，请先核对原件')
  }
  const backups = new Map()
  for (const [path, data] of sources) {
    const backup = join(root, `${path}.bak`)
    if (present(backup)) throw new Error(`${backup} 已存在，先核对备份，不覆盖`)
    backups.set(backup, data)
  }
  for (const [path, data] of backups) create(path, data)
  if (tracked.length) await git(root, ['rm', '--cached', '--', ...tracked])
  if (text) create(join(root, PROJECT_FILE), text)
  return `已迁移，原件保留，备份：${[...backups.keys()].join('、')}${tracked.length ? '；取消跟踪已暂存，请核对 git diff --cached' : ''}`
}

function registration(root, state, options) {
  const { description, integration, check, publish } = options
  if (options.draft === true) {
    if (!description?.trim() && !state.config?.description) throw new Error('首次登记需要 --description "一句话说明项目"')
    if (check || publish) throw new Error('骨架登记不接受 --check 或 --publish')
    return composeDraftProjectFile({ description: description?.trim() || state.config.description, integration, project: state.source })
  }
  if (integration === undefined) {
    if (check || publish) throw new Error('请用 --integration 选择接入方式')
    if (state.file) return
    if (present(join(root, LEGACY_DELIVERY_FILE))) {
      throw new Error('发现旧配置，请用 project migrate 迁移，或加 --integration none 仅登记')
    }
  } else if (!['none', 'ci', 'cd', 'full'].includes(integration)) throw new Error('接入方式只能是 none、full、ci 或 cd')
  const summary = description?.trim() || state.config?.description
  if (!summary) throw new Error('首次登记需要 --description "一句话说明项目"')
  if (integration === undefined) return composeProjectFile({ description: summary })
  if (state.config?.draft) throw new Error('请先补全 .bruma/project.yml 并移除 status: draft，再由用户确认启用')
  const read = name => present(join(root, name)) ? readFileSync(join(root, name), 'utf8') : undefined
  const cd = integration === 'cd' || integration === 'full'
  const text = composeLocalProjectFile({ description: summary, integration, project: state.source, check, publish,
    delivery: cd && !state.config?.configuredCD ? read(LEGACY_DELIVERY_FILE) : undefined })
  const config = localConfig(text)
  validateIntegration(config, integration ?? 'none')
  return text
}

function replaceFile(path, text) {
  const temp = `${path}.${randomUUID()}.tmp`
  create(temp, text)
  try { renameSync(temp, path) } catch (error) { unlinkSync(temp); throw error }
}

const run = promisify(execFile)
async function ghApi(route, jq) {
  const { stdout } = await run('gh', ['api', '--hostname', 'github.com', route, '--jq', jq], { env: childEnv(), timeout: 15_000 })
  return stdout.trim()
}

// 仅人工操作查询权限。发现和队列准入只复核本机批准绑定的仓库、配置和接入方式。
async function checkAccess(repo, { gh = ghApi, confirmExternalOwner }) {
  if (!repo) throw new Error('本地仓库未配置 GitHub origin；可仅登记，不能启用 PR 型 CI/CD')
  let login, access
  try {
    login = await gh('user', '.login')
    if (!login || login === 'null') throw new Error()
  } catch { throw new Error('无法读取当前 GitHub 账号，请检查 gh 安装、网络和 gh auth login 登录状态') }
  try {
    access = JSON.parse(await gh(`repos/${repo}`, '{owner: .owner.login, push: (.permissions.push // false), admin: (.permissions.admin // false)}'))
    if (typeof access.owner !== 'string' || !access.owner) throw new Error()
  } catch { throw new Error(`无法通过 gh 查询 ${repo} 的写权限，请检查仓库地址、网络及 gh 登录状态`) }
  if (access.push !== true && access.admin !== true) {
    throw new Error(`当前 GitHub 账号 ${login} 对 ${repo} 没有写权限；请先 fork 并切换 origin，或改选仅登记（none）`)
  }
  const externalOwner = access.owner.toLowerCase() !== login.toLowerCase()
  if (externalOwner && confirmExternalOwner !== true) {
    throw new Error(`仓库 ${repo} 属于 ${access.owner}，不是当前 GitHub 账号 ${login}。启用 CI/CD 可能向该仓库写入状态、合并或发布。确认后请加 --confirm-external-owner`)
  }
  return externalOwner
}

export async function changeProject(settings, action, cwd, options = {}) {
  const root = await projectRoot(cwd)
  const settingsPath = options.settingsPath ?? settingsFile(homedir())
  const item = (await candidates(settings, settingsPath, root)).find(project => project.path === root)
  if (!item) throw new Error('无法读取所选主仓库')
  if (item.error) throw new Error(item.error)
  const state = await inspect(root)
  if (action !== 'migrate') checkTracking(state)
  if (action === 'unregister' && state.file !== PROJECT_FILE) throw new Error('项目未登记')
  const integration = action === 'unregister' ? 'none' : options.integration ?? state.config?.intendedIntegration ?? state.config?.integration ?? 'none'
  if (item.deliveryError && integration !== 'none') throw new Error(item.deliveryError)
  const text = action === 'register' && registration(root, state, options)
  const externalOwner = (integration !== 'none' || (action === 'migrate' && !state.file)) && await checkAccess(item.repo, options)
  const active = join(root, PROJECT_FILE), saved = join(root, disabled)
  await ensureIgnored(['.bruma/'])
  if (!state.folder) mkdirSync(dirname(active))
  await checkIgnored(root)
  let message
  if (action === 'migrate') message = await migrate(root, state, options)
  else if (action === 'unregister') {
    clearApprovedConfig(settingsPath, root)
    move(active, saved)
    message = `已注销，保留 ${disabled}`
  } else if (text) {
    if (state.file === PROJECT_FILE) {
      if (readFileSync(active, 'utf8') !== state.source) throw new Error('项目配置已变化，请刷新后重试')
      if (text !== state.source) replaceFile(active, text)
    } else {
      create(active, text)
      if (state.file === disabled) unlinkSync(saved)
    }
    message = options.integration === undefined ? (state.file ? '已登记，原配置未改动' : '已登记，未配置 CI/CD') : '已登记，' + integrationName(integration)
  } else if (state.file === disabled && options.integration !== undefined) {
    const previous = readFileSync(saved, 'utf8')
    const config = composeLocalProjectFile({ description: options.description?.trim() || state.config?.description || item.repo || item.name, integration,
      project: previous,
      ...(present(join(root, LEGACY_DELIVERY_FILE)) ? { delivery: readFileSync(join(root, LEGACY_DELIVERY_FILE), 'utf8') } : {}),
      ...(options.check ? { check: options.check } : {}), ...(options.publish ? { publish: options.publish } : {}) })
    validateIntegration(localConfig(config, PROJECT_FILE), integration)
    create(active, config)
    unlinkSync(saved)
    message = '已恢复登记，' + integrationName(integration)
  } else if (state.file === disabled) {
    move(saved, active)
    message = '已原样恢复登记'
  } else message = '已登记，原配置未改动'
  rememberProject(settingsPath, root)
  const current = await checked(item)
  if (action === 'register' && (current.config.ci || current.config.cd)) {
    if (current.source !== (text || state.source)) throw new Error('项目配置已变化，请刷新后重试')
    const approval = readApprovedConfig(settingsPath, root)
    const alreadyApproved = approval?.revision === current.revision && approval.repo === item.repo && approval.integration === current.config.integration
    if (!options.noApprove && (options.integration !== undefined || alreadyApproved)) {
      approveProjectConfig(settingsPath, root, { repo: item.repo, revision: current.revision, integration: current.config.integration, externalOwner })
    }
  }
  const project = projectInfo(item, current, settingsPath)
  return { ...project, message: options.draft ? configHint(project) : message }
}

export async function confirmProject(settings, cwd, options = {}) {
  const settingsPath = options.settingsPath ?? settingsFile(homedir())
  const root = await projectRoot(cwd)
  const item = (await candidates(settings, settingsPath)).find(p => p.path === root)
  if (!item) throw new Error('项目未登记或不在本机发现范围')
  if (item.error || item.deliveryError) throw new Error(item.error || item.deliveryError)
  const state = await checked(item)
  if (state.file !== PROJECT_FILE) throw new Error('项目未登记或已注销')
  if (state.config.draft) throw new Error('请先补全 .bruma/project.yml 并移除 status: draft，再由用户确认启用')
  if (!state.config.ci && !state.config.cd) throw new Error('项目仅登记，未配置 CI/CD')
  if (options.revision !== undefined && (options.revision !== state.revision || options.repo !== item.repo)) {
    throw new Error('项目配置或仓库已变化，请刷新并重新核对摘要')
  }
  const externalOwner = await checkAccess(item.repo, options)
  approveProjectConfig(settingsPath, root, { repo: item.repo, revision: state.revision, integration: state.config.integration, externalOwner })
  return { ...projectInfo(item, state, settingsPath), message: '已确认启用 ' + integrationName(state.config.integration) }
}
