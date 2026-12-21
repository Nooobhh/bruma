/**
 * 找本机的项目报给中台：项目根下（往下两层，`group/app` 这种也算）origin 在你的 GitHub 账号下、
 * 放了 `.bruma/project.yml` 的仓库。认开发项目的规则和开发进度同步共用（sync.mjs 的 projectOf），名字也一样，
 * 这样中台的项目和开发线对得上；project.yml 写了 name 就用它。设置里排除的目录不算（见 settings.mjs）。
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { projectOf } from '../hooks/sync.mjs'
import { PROJECT_FILE, parseProjectFile } from './project.ts'
import type { Agent } from '../../shared/agents.ts'

export interface Found { name: string; description: string; path: string; repo?: string; agent?: Agent; delivery?: boolean }

export const repoOf = (origin: string) => /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(origin.trim())?.[1]

/** 主仓库（.git 是目录）才算；worktree 的 .git 是个文件，它和主仓库是同一个项目，不另报。 */
const isRepo = (dir: string) => { try { return statSync(join(dir, '.git')).isDirectory() } catch { return false } }
/** 两层以内的 git 仓库目录；隐藏目录不看。 */
export function repos(root: string, { strict = false, skip }: { strict?: boolean; skip?: (dir: string) => boolean } = {}): string[] {
  const dirs = (at: string) => {
    try {
      return readdirSync(at, { withFileTypes: true }).filter(item => item.isDirectory() && !item.name.startsWith('.'))
        .map(item => join(at, item.name)).filter(dir => !skip?.(dir))
    } catch (error) { if (strict) throw error; return [] }
  }
  return dirs(root).flatMap(dir => isRepo(dir) ? [dir] : existsSync(join(dir, '.git')) ? [] : dirs(dir).filter(isRepo))
}

/** 读工作区里的 project.yml；没有返回 undefined。 */
export const fromWorkTree = async (dir: string): Promise<string | undefined> => {
  const file = join(dir, PROJECT_FILE)
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined
}

/**
 * `origin` 读仓库的 origin 地址，读不到返回空字符串；`read` 读这个仓库的 project.yml，没有返回 undefined。
 * 执行方读的是默认分支（origin/HEAD，交付认的也是它）上的，本机检出停在哪条分支都不影响。
 * 配置写错的项目不报，写进 `problems` 让执行方记日志。
 */
export async function discover(root: string, origin: (dir: string) => Promise<string>, read: (dir: string) => Promise<string | undefined> = fromWorkTree,
  mine: { owners: string[]; exclude: string[] } = { owners: [], exclude: [] }): Promise<{ projects: Found[]; problems: string[] }> {
  const real = (path: string) => { try { return realpathSync(path) } catch { return path } }
  const top = real(root)
  const projects: Found[] = []
  const problems: string[] = []
  for (const dir of repos(top)) {
    const url = await origin(dir).catch(() => '')
    const found = projectOf(dir, { projects: top, ...mine }, url)
    if (!found) continue
    const text = await read(dir).catch(() => undefined)
    if (text === undefined) continue
    try {
      const config = parseProjectFile(text, `${found.name} 的 ${PROJECT_FILE}`)
      const repo = repoOf(url)
      const name = config.name ?? found.name
      if (projects.some(item => item.name === name)) { problems.push(`${found.name}：项目名 ${name} 和别的项目重了，没报`); continue }
      projects.push({ name, description: config.description, path: dir, ...(repo ? { repo } : {}), ...(config.agent ? { agent: config.agent } : {}), ...(config.delivery ? { delivery: true } : {}) })
    } catch (error) { problems.push(error instanceof Error ? error.message : String(error)) }
  }
  return { projects, problems }
}
