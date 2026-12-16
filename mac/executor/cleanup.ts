/**
 * PR 合并之后，把本机上那条分支和它的 worktree 清掉。交付合并时已经删了 GitHub 上的分支，这里管本机：
 *   - 它检出在一个 worktree 里（.worktrees/ 下的那种）→ 移除 worktree；
 *   - 它检出在主目录里 → 主目录切回默认分支并跟上最新；
 *   - 然后删本机分支。
 * 只清确实做完了的：GitHub 上已经没有这条分支了、有一个已合并的 PR、本机没有比 PR 多出来的提交、工作区是干净的。
 * 差一条就不动（还没做完的本地分支、还有没提交的改动、合并后又在本机接着提交了的）。直通合入的由 `bruma ship` 自己当场清。
 * worktree 不是删掉，是挪进废纸篓：里面被 .gitignore 忽略的文件（.env、本机配置、本地数据）git 看不见、也不在历史里，删了就找不回来。
 */
import { mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

export interface CleanupIO {
  /** 在仓库里跑 git，返回标准输出；失败抛错。 */
  git(args: string[]): Promise<string>
  gh(args: string[]): Promise<string>
  /** 把一个目录挪进废纸篓。 */
  discard(path: string): Promise<void>
}

/** 把目录挪进废纸篓（默认是 macOS 的 ~/.Trash），名字后面带上时间免得重名；返回挪到了哪。 */
export function toTrash(path: string, trash = join(homedir(), '.Trash')): string {
  mkdirSync(trash, { recursive: true })
  const to = join(trash, `${basename(path)}-${new Date().toISOString().replace(/[:.]/g, '-')}`)
  renameSync(path, to)
  return to
}

const quiet = (promise: Promise<string>) => promise.then(text => text.trim(), () => '')

/** `git worktree list --porcelain` 的各个检出：第一个是主目录。 */
export function parseWorktrees(text: string): { path: string; branch?: string }[] {
  return text.split('\n\n').filter(block => block.trim()).map(block => {
    const lines = block.split('\n')
    const branch = lines.find(line => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length)
    return { path: lines.find(line => line.startsWith('worktree '))!.slice('worktree '.length), ...(branch ? { branch } : {}) }
  })
}

/**
 * 清一个仓库；返回清了什么（给日志看）。`dir` 是主目录，`repo` 是 owner/name，`base` 是默认分支。
 * 中台派的工单分支（bruma/<工单>）只清 `finished` 里的（结束了的工单）：工单开着时，它的检出就是会话在干活的目录。
 * 结束了的工单检出着也没人在用，头提交已经在默认分支里的（只读的活、没提交过）连 worktree 一起清。
 */
export async function sweep(io: CleanupIO, dir: string, repo: string, base: string, finished: ReadonlySet<string> = new Set()): Promise<string[]> {
  // `dir` 可以是这个仓库的任何一个检出；下面都在主目录里做。
  const worktrees = parseWorktrees(await io.git(['-C', dir, 'worktree', 'list', '--porcelain']))
  if (!worktrees.length) return []
  const main = worktrees[0]!.path
  const git = (...args: string[]) => io.git(['-C', main, ...args])
  await git('fetch', '-q', '--prune', 'origin')
  const cleaned: string[] = []
  const branches = (await git('for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n')
    .filter(name => name && name !== base && (finished.has(name) || !/^bruma\/[0-9a-f]{8}$/.test(name)))
  for (const branch of branches) {
    // GitHub 上还有这条分支的不看。推没推过不靠本机记的上游认（不带 -u 推的没有）：下面“有已合并的 PR、本机没多提交”就说明推过。
    if (await quiet(git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`))) continue
    const tip = await quiet(git('rev-parse', branch))
    const at = worktrees.filter(item => item.branch === branch)
    let done: string
    // 头提交已经在默认分支里（没走 PR 合进去的、建了没用上的）：删掉不丢任何东西。检出着的不动，可能是刚建好、还没提交；结束了的工单除外。
    if ((!at.length || finished.has(branch)) && await git('merge-base', '--is-ancestor', tip, `origin/${base}`).then(() => true, () => false)) done = `改动已经都在 ${base} 里`
    else {
      const found = await quiet(io.gh(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'merged', '--json', 'number,headRefOid', '--limit', '1']))
      const pr = (found ? JSON.parse(found) as { number: number; headRefOid: string }[] : [])[0]
      if (!pr) continue
      // 本机没有比合并的那个 PR 多出来的提交。PR 的头提交本机不一定有，先拉一下。
      if (tip !== pr.headRefOid) {
        await quiet(git('fetch', '-q', 'origin', `refs/pull/${pr.number}/head`))
        if (!(await git('merge-base', '--is-ancestor', tip, pr.headRefOid).then(() => true, () => false))) continue
      }
      done = `PR #${pr.number} 已合并`
    }
    const dirty = (await Promise.all(at.map(item => io.git(['-C', item.path, 'status', '--porcelain'])))).some(text => text.trim())
    if (dirty) continue
    for (const item of at) {
      if (item.path === main) {
        await git('switch', '-q', base)
        await quiet(git('merge', '-q', '--ff-only', `origin/${base}`))
        cleaned.push(`${main} 切回 ${base}`)
      } else {
        await io.discard(item.path)
        await git('worktree', 'prune')
        cleaned.push(`worktree ${item.path} 挪进了废纸篓`)
      }
    }
    await git('branch', '-D', branch)
    cleaned.push(`删掉本机分支 ${branch}（${done}）`)
  }
  return cleaned
}
