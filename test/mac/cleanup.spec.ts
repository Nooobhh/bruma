/** PR 合并后清本机的分支和 worktree：用真的 git（临时的裸仓库当 origin），gh 是假的。 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { inUse, parseProcs, parseWorktrees, sweep, toTrash, type Proc } from '../../mac/executor/cleanup.ts'

// 每个用例要起几十次真的 git；和别的测试文件一起跑时机器忙，默认的 5 秒不够。
vi.setConfig({ testTimeout: 30_000 })

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-cleanup-')))
  const origin = join(root, 'origin.git'), work = join(root, 'work')
  const raw = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  mkdirSync(origin); raw(origin, ['init', '-q', '--bare'])
  mkdirSync(work); raw(work, ['init', '-q']); raw(work, ['remote', 'add', 'origin', origin])
  writeFileSync(join(work, 'a.txt'), 'one\n'); raw(work, ['add', '-A']); raw(work, ['commit', '-q', '-m', 'init']); raw(work, ['push', '-q', '-u', 'origin', 'main'])
  const git = (...args: string[]) => raw(work, args).trim()
  /** 已合并的 PR：分支名 → 合并时的头提交。 */
  const merged = new Map<string, string>()
  const trash = join(root, 'trash')
  /** 本机进程的工作目录：假的，用例往里放；`lsof.works` 为 false 时查不了。 */
  const procs: Proc[] = []
  const lsof = { works: true }
  const io = {
    // 废纸篓也在临时目录里，不碰本机真的。
    discard: async (path: string) => { toTrash(path, trash) },
    processes: async () => { if (!lsof.works) throw new Error('lsof 失败'); return procs },
    git: async (args: string[]) => raw(root, args),
    gh: async (args: string[]) => { const head = args[args.indexOf('--head') + 1]!; return merged.has(head) ? JSON.stringify([{ number: 7, headRefOid: merged.get(head) }]) : '[]' },
  }
  /** 开一条分支、提交、推上去（`upstream` 为 false 就不带 -u 推）；`where` 给了就开在那个 worktree 里。 */
  const branch = (name: string, where?: string, upstream = true) => {
    const dir = where ? join(work, where) : work
    if (where) raw(work, ['worktree', 'add', '-q', '-b', name, where]); else raw(work, ['switch', '-q', '-c', name])
    writeFileSync(join(dir, `${name.replace('/', '-')}.txt`), 'x\n'); raw(dir, ['add', '-A']); raw(dir, ['commit', '-q', '-m', name]); raw(dir, ['push', '-q', ...(upstream ? ['-u'] : []), 'origin', name])
    return { dir, tip: raw(dir, ['rev-parse', 'HEAD']).trim() }
  }
  /** 像交付那样：PR 合并（squash 出一个新提交进 main），GitHub 上的分支删掉。 */
  const mergePr = (name: string, tip: string) => {
    merged.set(name, tip)
    const scratch = join(root, `m-${name.replace('/', '-')}`)
    raw(root, ['clone', '-q', origin, scratch]); writeFileSync(join(scratch, `${name.replace('/', '-')}.txt`), 'x\n'); raw(scratch, ['add', '-A']); raw(scratch, ['commit', '-q', '-m', `${name} (#7)`]); raw(scratch, ['push', '-q', 'origin', 'main'])
    raw(origin, ['branch', '-q', '-D', name])
  }
  return { work, git, io, branch, mergePr, raw, trash, procs, lsof }
}

describe('PR 合并后清本机的分支和 worktree', () => {
  it('分支检出在 worktree 里：移除 worktree、删本机分支；检出在主目录里：切回 main 并跟上、删分支', async () => {
    const t = setup()
    const a = t.branch('fix/a', '.worktrees/a')
    t.mergePr('fix/a', a.tip)
    // worktree 里有被 .gitignore 忽略的本机文件（git 看不见、不在历史里）：不能跟着一起删没了。
    writeFileSync(join(t.work, '.git', 'info', 'exclude'), '.env\n')
    writeFileSync(join(a.dir, '.env'), 'SECRET=1\n')
    expect(await sweep(t.io, t.work, 'owner/app', 'main')).toEqual([`worktree ${a.dir} 挪进了废纸篓`, '删掉本机分支 fix/a（PR #7 已合并）'])
    expect(existsSync(a.dir)).toBe(false)
    expect(t.git('branch', '--list', 'fix/a')).toBe('')
    expect(t.git('worktree', 'list').split('\n'), 'git 里也不再登记它').toHaveLength(1)
    const kept = readdirSync(t.trash)
    expect(kept).toHaveLength(1)
    expect(kept[0]).toMatch(/^a-/)
    expect(readFileSync(join(t.trash, kept[0]!, '.env'), 'utf8'), '忽略的文件在废纸篓里找得回来').toBe('SECRET=1\n')

    const b = t.branch('fix/b')
    t.mergePr('fix/b', b.tip)
    const cleaned = await sweep(t.io, t.work, 'owner/app', 'main')
    expect(cleaned).toEqual([`${t.work} 切回 main`, '删掉本机分支 fix/b（PR #7 已合并）'])
    expect(t.git('symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(t.git('log', '-1', '--format=%s'), '跟上了最新的 main').toBe('fix/b (#7)')
    expect(await sweep(t.io, t.work, 'owner/app', 'main'), '再跑一遍没东西可清').toEqual([])
  })

  it('没做完的不动：还开着的 PR、没推过的本地分支、有没提交的改动、合并后本机又多了提交、中台派的工单分支', async () => {
    const t = setup()
    const open = t.branch('feat/open', '.worktrees/open')
    const dirty = t.branch('fix/dirty', '.worktrees/dirty')
    const more = t.branch('fix/more', '.worktrees/more')
    const ticket = t.branch('bruma/abc12345', '.worktrees/ticket')
    t.raw(t.work, ['worktree', 'add', '-q', '-b', 'feat/local', '.worktrees/local'])
    t.mergePr('fix/dirty', dirty.tip); t.mergePr('fix/more', more.tip); t.mergePr('bruma/abc12345', ticket.tip)
    writeFileSync(join(dirty.dir, 'untracked.txt'), '还没提交')
    writeFileSync(join(more.dir, 'later.txt'), 'x\n'); t.raw(more.dir, ['add', '-A']); t.raw(more.dir, ['commit', '-q', '-m', '合并后又加的'])
    expect(await sweep(t.io, t.work, 'owner/app', 'main')).toEqual([])
    for (const dir of [open.dir, dirty.dir, more.dir, ticket.dir, join(t.work, '.worktrees/local')]) expect(existsSync(dir), dir).toBe(true)
    expect(t.git('branch', '--list', 'feat/open', 'fix/dirty', 'fix/more', 'bruma/abc12345', 'feat/local').split('\n')).toHaveLength(5)
  })

  it('本机的分支比合并的 PR 落后（没拉最新的推送）也算做完了；从哪个检出目录调用都在主目录里做', async () => {
    const t = setup()
    const c = t.branch('fix/c', '.worktrees/c')
    // PR 合并时的头提交比本机多一个（别处又推过一次）。
    writeFileSync(join(c.dir, 'more.txt'), 'x\n'); t.raw(c.dir, ['add', '-A']); t.raw(c.dir, ['commit', '-q', '-m', '别处推的']); t.raw(c.dir, ['push', '-q', 'origin', 'fix/c'])
    const head = t.raw(c.dir, ['rev-parse', 'HEAD']).trim()
    t.raw(c.dir, ['reset', '-q', '--hard', 'HEAD~1'])
    const other = t.branch('feat/other', '.worktrees/other')
    t.mergePr('fix/c', head)
    expect(await sweep(t.io, other.dir, 'owner/app', 'main')).toEqual([`worktree ${c.dir} 挪进了废纸篓`, '删掉本机分支 fix/c（PR #7 已合并）'])
    expect(existsSync(other.dir)).toBe(true)
  })

  it('推的时候没带 -u（本机没记上游）的分支：PR 合并了照样清', async () => {
    const t = setup()
    const d = t.branch('fix/d', '.worktrees/d', false)
    expect(t.raw(t.work, ['config', '--default', '', 'branch.fix/d.remote']).trim(), '确实没记上游').toBe('')
    t.mergePr('fix/d', d.tip)
    expect(await sweep(t.io, t.work, 'owner/app', 'main')).toEqual([`worktree ${d.dir} 挪进了废纸篓`, '删掉本机分支 fix/d（PR #7 已合并）'])
    expect(t.git('branch', '--list', 'fix/d')).toBe('')
  })

  it('没走 PR、改动已经全在 main 里的分支也清（不问 GitHub）；GitHub 上还有的、检出着的、有自己提交的不动', async () => {
    const t = setup()
    // 直接合进 main 的旧分支：main 快进到它，GitHub 上的分支删了。
    const old = t.branch('feat/old')
    t.git('switch', '-q', 'main'); t.git('merge', '-q', '--ff-only', 'feat/old'); t.git('push', '-q', 'origin', 'main'); t.git('push', '-q', 'origin', '--delete', 'feat/old')
    // 建了没用上、没检出的空分支；GitHub 上还留着的已合并分支；检出在 worktree 里、还没提交的新分支。
    t.git('branch', 'feat/unused')
    t.git('branch', 'feat/kept', old.tip); t.git('push', '-q', 'origin', 'feat/kept')
    t.raw(t.work, ['worktree', 'add', '-q', '-b', 'feat/fresh', '.worktrees/fresh'])
    // 没推过、没检出，但有自己的提交（做了一半放着的）：不能删。
    t.git('switch', '-q', '-c', 'feat/wip'); writeFileSync(join(t.work, 'wip.txt'), 'x\n'); t.git('add', '-A'); t.git('commit', '-q', '-m', '做了一半'); t.git('switch', '-q', 'main')
    const asked: string[][] = []
    const io = { ...t.io, gh: async (args: string[]) => { asked.push(args); return '[]' } }
    expect(await sweep(io, t.work, 'owner/app', 'main')).toEqual(['删掉本机分支 feat/old（改动已经都在 main 里）', '删掉本机分支 feat/unused（改动已经都在 main 里）'])
    expect(t.git('branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['feat/fresh', 'feat/kept', 'feat/wip', 'main'])
    expect(asked.map(args => args[args.indexOf('--head') + 1]).sort(), '剩下的才去问有没有合并的 PR').toEqual(['feat/fresh', 'feat/wip'])
  })

  it('结束了的工单的分支一起清：PR 合并了的、没提交过的连 worktree 一起清；没合并的、有没提交改动的、没结束的工单不动', async () => {
    const t = setup()
    const merged = t.branch('bruma/aaaa1111', '.worktrees/merged')
    t.mergePr('bruma/aaaa1111', merged.tip)
    // 只读的活：worktree 建了、一个提交也没有。
    t.raw(t.work, ['worktree', 'add', '-q', '-b', 'bruma/bbbb2222', '.worktrees/idle'])
    const idle = join(t.work, '.worktrees/idle')
    const unmerged = t.branch('bruma/cccc3333', '.worktrees/unmerged')
    t.raw(t.work, ['worktree', 'add', '-q', '-b', 'bruma/dddd4444', '.worktrees/dirty'])
    const dirty = join(t.work, '.worktrees/dirty')
    writeFileSync(join(dirty, 'note.txt'), '还没提交')
    // 工单还开着：PR 合并了也不动，它的检出可能还有会话在用。
    const open = t.branch('bruma/ffff6666', '.worktrees/open')
    t.mergePr('bruma/ffff6666', open.tip)
    const finished = new Set(['bruma/aaaa1111', 'bruma/bbbb2222', 'bruma/cccc3333', 'bruma/dddd4444', 'bruma/eeee5555'])
    expect(await sweep(t.io, t.work, 'owner/app', 'main', finished)).toEqual([
      `worktree ${merged.dir} 挪进了废纸篓`, '删掉本机分支 bruma/aaaa1111（PR #7 已合并）',
      `worktree ${idle} 挪进了废纸篓`, '删掉本机分支 bruma/bbbb2222（改动已经都在 main 里）'])
    for (const dir of [unmerged.dir, dirty, open.dir]) expect(existsSync(dir), dir).toBe(true)
    expect(t.git('branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['bruma/cccc3333', 'bruma/dddd4444', 'bruma/ffff6666', 'main'])
  })

  it('worktree 里还有会话在用（后台在等合并结果）：这一遍不清、说清为什么；下一遍没人用了再清', async () => {
    const t = setup()
    const a = t.branch('fix/a', '.worktrees/a')
    t.mergePr('fix/a', a.tip)
    // 会话的主进程停在主目录（启动的地方），它在 worktree 子目录里起了个后台循环等合并结果；隔壁同名前缀的目录不算。
    t.procs.push({ pid: 100, pgid: 100, ppid: 1, command: 'claude', cwd: t.work },
      { pid: 4242, pgid: 4242, ppid: 100, command: 'zsh', cwd: join(a.dir, 'src') },
      { pid: 4300, pgid: 4300, ppid: 100, command: 'zsh', cwd: `${a.dir}-other` })
    expect(await sweep(t.io, t.work, 'owner/app', 'main')).toEqual([`worktree ${a.dir} 还有进程在用（zsh 4242），留到下一遍再清（fix/a：PR #7 已合并）`])
    expect(existsSync(a.dir)).toBe(true)
    expect(t.git('branch', '--list', 'fix/a'), '分支也留着').not.toBe('')

    // 等的循环结束了：下一遍照常清，主目录里的会话不挡。
    t.procs.splice(1, 1)
    expect(await sweep(t.io, t.work, 'owner/app', 'main')).toEqual([`worktree ${a.dir} 挪进了废纸篓`, '删掉本机分支 fix/a（PR #7 已合并）'])
    expect(existsSync(a.dir)).toBe(false)
    expect(t.git('branch', '--list', 'fix/a')).toBe('')
  })

  it('查不了有没有进程在用：当有人在用，不清', async () => {
    const t = setup()
    const a = t.branch('fix/a', '.worktrees/a')
    t.mergePr('fix/a', a.tip)
    t.lsof.works = false
    expect(await sweep(t.io, t.work, 'owner/app', 'main')).toEqual([`worktree ${a.dir} 查不了有没有进程在用（lsof 失败），留到下一遍再清（fix/a：PR #7 已合并）`])
    expect(existsSync(a.dir)).toBe(true)
  })

  it('读 lsof 列的进程和工作目录；认谁在用一个目录时，自己和上级进程所在的组不算', async () => {
    const procs = parseProcs('p1\ng1\nR0\nclaunchd\nfcwd\nn/\np20\ng20\nR1\nczsh\nfcwd\nn/r/.worktrees/x\np21\ng20\nR20\nctail\nfcwd\nn/r/.worktrees/x/src\np30\ng30\nR1\ncsleep\nfcwd\nn/r/.worktrees/x\n')
    expect(procs).toEqual([{ pid: 1, pgid: 1, ppid: 0, command: 'launchd', cwd: '/' }, { pid: 20, pgid: 20, ppid: 1, command: 'zsh', cwd: '/r/.worktrees/x' },
      { pid: 21, pgid: 20, ppid: 20, command: 'tail', cwd: '/r/.worktrees/x/src' }, { pid: 30, pgid: 30, ppid: 1, command: 'sleep', cwd: '/r/.worktrees/x' }])
    expect(await inUse(async () => procs, '/r/.worktrees/x')).toBe('还有进程在用（zsh 20、tail 21、sleep 30）')
    expect(await inUse(async () => procs, '/r/.worktrees/x', 21), '自己那一组不算，别的组照算').toBe('还有进程在用（sleep 30）')
    expect(await inUse(async () => procs, '/r/.worktrees/y')).toBe('')
    // launchd 起的执行方没设 locale：lsof 把中文写成 `\xe4` 这样的字节，反斜杠写成 `\\`。还原了才认得出 worktree。
    const escaped = parseProcs('p40\ng40\nR1\ncsleep\nfcwd\nn/r/.worktrees/\\xe4\\xbf\\xae\\xe5\\xa4\\x8d a\\\\b/src\n')
    expect(escaped[0]!.cwd).toBe('/r/.worktrees/修复 a\\b/src')
    expect(await inUse(async () => escaped, '/r/.worktrees/修复 a\\b')).toBe('还有进程在用（sleep 40）')
  })

  it('读 git worktree list', () => {
    expect(parseWorktrees('worktree /r\nHEAD aaa\nbranch refs/heads/main\n\nworktree /r/.worktrees/x\nHEAD bbb\nbranch refs/heads/fix/x\n\nworktree /w/deliver\nHEAD ccc\ndetached\n'))
      .toEqual([{ path: '/r', branch: 'main' }, { path: '/r/.worktrees/x', branch: 'fix/x' }, { path: '/w/deliver' }])
  })
})
