/**
 * 推送前查私有词装在哪（检查本身见 mac/hooks/private-words.mjs）：项目根下（往下两层，认仓库的规则和开发进度同步共用）
 * GitHub 上公开的仓库，往它的 pre-push 写一个包装；不再公开的摘掉。
 * 不用全局的 core.hooksPath（会让各仓库自己的钩子全部失效），macOS 自带的 git 也还不支持在配置里登记钩子，所以只装进要查的仓库。
 * 公开不公开在装的时候按仓库问 GitHub（改过名的 GitHub 会跟过去，不能拿名字去比一份列表），推送时不联网；`bruma hooks install` 每次发布都重跑，新公开的仓库下次发布就装上。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { MARKER, hookScript, readWords, wordsFile } from '../hooks/private-words.mjs'
import { projectOf } from '../hooks/sync.mjs'
import { repos } from '../executor/discover.ts'

export interface PushCheckIO {
  home: string
  settings: { projects: string; owners: string[]; exclude: string[] }
  /** 在仓库目录里跑 git，返回标准输出；失败抛错。 */
  git(dir: string, args: string[]): Promise<string>
  /** GitHub 上这个仓库（`owner/name`，改过名的旧名字也行）现在是 `public` 还是 `private`；查不到抛错。 */
  visibility(repo: string): Promise<string>
  /** 包装里写的 node 和检查脚本的绝对路径。 */
  node: string; script: string
}

const repoOf = (origin: string) => /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(origin.trim())?.[1]
const ours = (file: string) => { try { return readFileSync(file, 'utf8').includes(MARKER) } catch { return false } }
/** git 实际会跑的 pre-push：仓库自己设了 core.hooksPath 的就不在 .git/hooks 下。 */
const hookOf = (io: PushCheckIO, dir: string) => io.git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push']).then(text => text.trim())
const defaultHook = (dir: string) => `${dir}/.git/hooks/pre-push`

export async function installPushChecks(io: PushCheckIO): Promise<string[]> {
  const words = readWords(io.home)
  const found: { dir: string; repo: string }[] = []
  for (const dir of repos(io.settings.projects)) {
    const origin = await io.git(dir, ['remote', 'get-url', 'origin']).catch(() => '')
    const repo = repoOf(origin)
    if (repo && projectOf(dir, io.settings, origin)) found.push({ dir, repo })
  }
  const done: string[] = []
  // 各仓库一起问；查不到的这次不动它。
  const open = await Promise.all(found.map(({ repo }) => io.visibility(repo).then(value => value.trim() === 'public', error => {
    done.push(`查不到 ${repo} 在 GitHub 上公不公开（${error instanceof Error ? error.message.slice(0, 120) : error}），它的推送前检查没动`)
    return undefined
  })))
  for (const [index, { dir, repo }] of found.entries()) {
    if (open[index] === undefined) continue
    const file = await hookOf(io, dir), mine = ours(file)
    if (!open[index]) {
      if (mine) { rmSync(file); done.push(`${repo} 不再公开，摘掉了推送前检查`) }
      continue
    }
    if (!words) { done.push(mine ? `${repo} 是公开的，词表 ${wordsFile(io.home)} 却不见了：检查留着，推送会被拦下，把词表放回去` : `${repo} 是公开的，没有词表（${wordsFile(io.home)}），没装推送前检查`); continue }
    if (file !== defaultHook(dir)) { done.push(`${repo} 是公开的，但它用自己的 core.hooksPath（${dirname(file)}），没装推送前检查`); continue }
    if (existsSync(file) && !mine) { done.push(`${repo} 是公开的，但已经有自己的 pre-push（${file}），没装推送前检查`); continue }
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, hookScript(io.node, io.script)); chmodSync(file, 0o755)
    if (!mine) done.push(`${repo} 是公开的，装上了推送前查私有词`)
  }
  return done
}

/** `bruma hooks remove`：项目根下 bruma 装的推送前检查都摘掉，不问 GitHub。 */
export async function removePushChecks(io: Pick<PushCheckIO, 'settings' | 'git'>): Promise<string[]> {
  const done: string[] = []
  for (const dir of repos(io.settings.projects)) {
    const file = await io.git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push']).then(text => text.trim(), () => defaultHook(dir))
    if (ours(file)) { rmSync(file); done.push(`摘掉了 ${dir} 的推送前检查`) }
  }
  return done
}
