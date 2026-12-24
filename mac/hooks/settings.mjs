/**
 * Mac 上你自己的设置：哪些仓库算你的开发项目、哪些机器是线上。和 Bruma.app、执行方同一份 executor.json（`bruma app install` 写的），
 * 这几项手动加，没写的按默认：
 * - `projectsRoot`：开发项目放哪，默认 ~/Project
 * - `owners`：GitHub 账号，origin 在这些账号下的仓库才算你的；不写就是 GitHub 上的都算
 * - `exclude`：projectsRoot 下不算开发项目的目录（相对它或绝对路径），不同步、不接交付、不管提交规矩
 * - `production`：线上机器的 SSH 主机名，中台派的工单会话连不得
 * 拦截和同步的 hook 也读它，所以只用 Node 自带模块；文件没有、读不懂、某项写错都按默认，不让 hook 出错。
 * 项目根和排除的目录读成真实路径（项目根是软链时换成链到的地方）：git、realpath 给的都是真实路径，拿来比的路径也要是真实路径。
 */
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const settingsFile = home => join(home, '.local', 'share', 'bruma', 'executor.json')

/** 没有执行方设置的旧 CLI、单独安装的 hook 仍可用。读坏了不能当成没装、连默认中台。 */
export function readExecutor(home = homedir()) {
  try { return JSON.parse(readFileSync(settingsFile(home), 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

/** 旧安装只有 hub，不能为了补 mode 改写正在使用的设置。只有个人偏好不算装过执行方。 */
export function workerMode(settings) {
  if (settings === undefined) return undefined
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('executor.json 要写成对象')
  if (settings.mode === 'standalone') return 'standalone'
  if (settings.mode !== undefined && settings.mode !== 'hub') throw new Error('执行方 mode 只支持 standalone 或 hub')
  if (typeof settings.hub === 'string' && settings.hub.trim()) return 'hub'
  if (['mode', 'repo', 'hub', 'tunnel'].some(key => key in settings)) throw new Error('中台模式缺少 hub')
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
  return { projects: root, owners: list(given.owners), exclude: list(given.exclude).map(dir => real(resolve(root, expand(dir, home)))), production: list(given.production), evaluate: evaluationModel(given.evaluate), evaluationBox: typeof given.evaluationBox === 'string' && given.evaluationBox.trim() ? given.evaluationBox.trim() : 'worker', confirmPaths: list(given.confirmPaths) }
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
