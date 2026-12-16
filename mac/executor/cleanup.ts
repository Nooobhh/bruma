/**
 * PR 合并之后，把本机上那条分支和它的 worktree 清掉。交付合并时已经删了 GitHub 上的分支，这里管本机：
 *   - 它检出在一个 worktree 里（.worktrees/ 下的那种）→ 移除 worktree；
 *   - 它检出在主目录里 → 主目录切回默认分支并跟上最新；
 *   - 然后删本机分支。
 * 只清确实做完了的：GitHub 上已经没有这条分支了、有一个已合并的 PR、本机没有比 PR 多出来的提交、工作区是干净的。
 * 差一条就不动（还没做完的本地分支、还有没提交的改动、合并后又在本机接着提交了的）。直通合入的由 `bruma ship` 自己当场清。
 * 做完了、worktree 里却还有进程在用的（会话在里面跑的命令、后台等合并的循环、在这开的 herdr 会话），这一遍不清，留到下一遍。
 * worktree 不是删掉，是挪进废纸篓：里面被 .gitignore 忽略的文件（.env、本机配置、本地数据）git 看不见、也不在历史里，删了就找不回来。
 */
import { mkdirSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

/** 本机的一个进程和它的工作目录。 */
export interface Proc { pid: number; pgid: number; ppid: number; command: string; cwd: string }

export interface CleanupIO {
  /** 在仓库里跑 git，返回标准输出；失败抛错。 */
  git(args: string[]): Promise<string>
  gh(args: string[]): Promise<string>
  /** 把一个目录挪进废纸篓。 */
  discard(path: string): Promise<void>
  /** 本机各进程的工作目录（`LSOF` 的输出经 `parseProcs`）；查不了抛错。 */
  processes(): Promise<Proc[]>
}

/**
 * 列出本机各进程工作目录的命令：带上进程组（-g）和父进程（-R），-w 不出警告。全机一次不到 0.1 秒。
 * lsof 在 /usr/sbin：launchd 给的 PATH 里有，写全路径免得别处起的进程 PATH 不全。
 */
export const LSOF = ['/usr/sbin/lsof', '-w', '-g', '-R', '-d', 'cwd', '-F', 'pgRcn'] as const

const ESCAPED: Record<string, number> = { b: 8, f: 12, n: 10, r: 13, t: 9, '\\': 92 }
/**
 * lsof 把路径里的反斜杠、控制字符写成 `\\`、`\n`，没设 UTF-8 locale 时（launchd 起的执行方就没设）非 ASCII 字节写成 `\xe4`：
 * 还原成原样，才能和 git 给的路径比。
 */
const lsofPath = (text: string) => Buffer.concat(text.split(/(\\x[0-9a-f]{2}|\\[bfnrt\\])/)
  .map((part, index) => Buffer.from(index % 2 ? [part[1] === 'x' ? parseInt(part.slice(2), 16) : ESCAPED[part[1]!]!] : part))).toString()

/** 读 `LSOF` 的输出：每个进程一段，`p` 编号、`g` 进程组、`R` 父进程、`c` 命令名，`n` 是工作目录。 */
export function parseProcs(text: string): Proc[] {
  const procs: Proc[] = []
  let at: Partial<Proc> = {}
  for (const line of text.split('\n')) {
    const field = line[0], value = line.slice(1)
    if (field === 'p') at = { pid: Number(value) }
    else if (field === 'g') at.pgid = Number(value)
    else if (field === 'R') at.ppid = Number(value)
    else if (field === 'c') at.command = value
    else if (field === 'n' && at.pid !== undefined && at.cwd === undefined) {
      at.cwd = lsofPath(value)
      procs.push({ pid: at.pid, pgid: at.pgid ?? at.pid, ppid: at.ppid ?? 0, command: at.command ?? '', cwd: at.cwd })
    }
  }
  return procs
}

/**
 * 有没有进程在用 `dir`（工作目录在它里面）：有就返回一句为什么不清，没有返回空字符串。
 * Claude Code 的主进程停在启动目录，`cd` 进 worktree 后在里面的是它每条命令的 shell 和后台任务；herdr 里在这开的会话整个在里面。
 * `self` 给了（ship 自己就在要清的 worktree 里跑）：它和上级进程（起它的 shell、agent、herdr 窗口）所在的进程组都不算，
 * 那是这条命令连同管道、agent 带着的辅助进程；agent 的后台任务各自成组，照样算。查不了也当有人在用，下一遍再看。
 */
export async function inUse(processes: () => Promise<Proc[]>, dir: string, self?: number): Promise<string> {
  let procs: Proc[]
  try { procs = await processes() }
  catch (error) { return `查不了有没有进程在用（${error instanceof Error ? error.message.slice(0, 200) : error}）` }
  const byPid = new Map(procs.map(proc => [proc.pid, proc]))
  const up = new Set<number>(), mine = new Set<number>()
  for (let proc = self === undefined ? undefined : byPid.get(self); proc && !up.has(proc.pid); proc = byPid.get(proc.ppid)) { up.add(proc.pid); mine.add(proc.pgid) }
  const users = procs.filter(proc => (proc.cwd === dir || proc.cwd.startsWith(`${dir}/`)) && !mine.has(proc.pgid))
  return users.length ? `还有进程在用（${users.slice(0, 3).map(proc => `${proc.command} ${proc.pid}`).join('、')}${users.length > 3 ? ` 等 ${users.length} 个` : ''}）` : ''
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
 * 清一个仓库；返回清了什么、哪些因为有进程在用留到下一遍（给日志看）。`dir` 是主目录，`repo` 是 owner/name，`base` 是默认分支。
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
    let busy = false
    for (const item of at.filter(item => item.path !== main)) {
      const why = await inUse(() => io.processes(), item.path)
      if (why) { cleaned.push(`worktree ${item.path} ${why}，留到下一遍再清（${branch}：${done}）`); busy = true }
    }
    if (busy) continue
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
