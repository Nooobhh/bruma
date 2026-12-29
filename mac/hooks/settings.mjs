/** 本机设置。owners 和 exclude 仅用于筛选推送检查的仓库，不参与 Worker 准入。 */
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const settingsFile = home => join(home, '.local', 'share', 'bruma', 'executor.json')

/** 单独安装的 Hook 可以没有执行方设置。 */
export function readExecutor(home = homedir()) {
  try { return JSON.parse(readFileSync(settingsFile(home), 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

/** 只有明确写明 standalone 才启用 Worker。 */
export function workerMode(settings) {
  if (settings === undefined) return undefined
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('executor.json 要写成对象')
  if (settings.mode === 'standalone') return 'standalone'
  if (settings.mode !== undefined) throw new Error('执行方 mode 只支持 standalone')
  return undefined
}

const list = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()) : []
const evaluationModel = value => {
  const item = Array.isArray(value) ? value[0] : undefined
  return item && typeof item.env === 'string' && item.env.trim() && typeof item.model === 'string' && item.model.trim()
    ? [{ env: item.env.trim(), model: item.model.trim(), ...(item.reasoning === true ? { reasoning: true } : {}) }] : []
}
const expand = (path, home) => path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : path
const real = path => { try { return realpathSync(path) } catch { return path } }

/** launchd、CLI 和 hook 的工作目录各不相同，项目根的相对路径都从 HOME 算。 */
export function projectsRoot(value, home = homedir()) {
  return typeof value === 'string' && value.trim() ? resolve(home, expand(value.trim(), home)) : join(home, 'Project')
}

/** 把设置里这几项读成能直接用的样子；`raw` 是 executor.json 的内容。 */
export function parseSettings(raw, home = homedir()) {
  const given = raw && typeof raw === 'object' ? raw : {}
  const root = real(projectsRoot(given.projectsRoot, home))
  return { projects: root, owners: list(given.owners), exclude: list(given.exclude).map(dir => real(resolve(root, expand(dir, home)))),
    evaluate: evaluationModel(given.evaluate) }
}

export function localSettings(home = homedir()) {
  try { return parseSettings(JSON.parse(readFileSync(settingsFile(home), 'utf8')), home) } catch { return parseSettings({}, home) }
}

/** GitHub 远端地址里的账号：https://github.com/<账号>/…、git@github.com:<账号>/…、ssh://git@ssh.github.com:443/<账号>/…；本机路径不算。 */
const GITHUB = /^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?(?:ssh\.)?github\.com(?::\d+)?\/|[^@/\s]+@(?:ssh\.)?github\.com:)([^/\s]+)\//i
export function githubRepo(origin) {
  const prefix = GITHUB.exec(origin)
  if (!prefix) return
  const name = /^([\w.-]+?)(?:\.git)?\/?$/i.exec(origin.slice(prefix[0].length))
  if (name) return `${prefix[1]}/${name[1]}`.toLowerCase()
}
/** origin 是不是 `owners` 里某个账号下的 GitHub 仓库；`owners` 是空的就是 GitHub 上的都算。账号不分大小写。 */
export function ownedBy(origin, owners) {
  const owner = GITHUB.exec(origin ?? '')?.[1]?.toLowerCase()
  return Boolean(owner) && (!owners.length || owners.some(item => item.toLowerCase() === owner))
}

const inside = (dir, root) => dir === root || dir.startsWith(root + '/')
/** 目录 `dir` 是不是在 `projects` 下某个不算开发项目的目录里；`exclude` 里的相对路径按 `projects` 算。 */
export const excluded = (dir, { projects, exclude }) => exclude.some(item => inside(dir, resolve(projects, item)))
