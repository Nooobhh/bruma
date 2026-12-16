/** bruma ship：用真的 git（临时的裸仓库当 origin）跑，gh 和检查是假的。 */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { BIG_LINES, FULL_LABEL, LANE_STATUS, ShipError, handedNotice, ship, type ShipIO } from '../../mac/cli/ship.ts'
import { toTrash, type Proc } from '../../mac/executor/cleanup.ts'
import { hookScript } from '../../mac/hooks/private-words.mjs'

// 每个用例要起几十次真的 git；和别的测试文件一起跑时机器忙，默认的 5 秒不够。
vi.setConfig({ testTimeout: 30_000 })

const PROJECT = `description: 练手
stages: { test: [npm test] }
lanes: { critical: [src/pay/**] }
delivery: { check: test, publish: ./deploy.sh }
`
function setup(options: { check?: number; prs?: { number: number; isDraft: boolean; url: string; title?: string }[]; project?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bruma-ship-'))
  const origin = join(root, 'origin.git'), work = join(root, 'work')
  const raw = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  mkdirSync(origin); raw(origin, ['init', '-q', '--bare'])
  mkdirSync(work); raw(work, ['init', '-q']); raw(work, ['remote', 'add', 'origin', origin])
  const write = (path: string, text: string) => { mkdirSync(join(work, path, '..'), { recursive: true }); writeFileSync(join(work, path), text) }
  const commit = (message: string) => { raw(work, ['add', '-A']); raw(work, ['commit', '-q', '-m', message]) }
  write('.bruma/project.yml', options.project ?? PROJECT); write('src/a.ts', 'one\n'); write('README.md', '# 练手\n')
  commit('init'); raw(work, ['push', '-q', '-u', 'origin', 'main']); raw(work, ['remote', 'set-head', 'origin', 'main'])
  const gh: string[][] = [], said: string[] = [], checks: string[][] = []
  /** 本机进程的工作目录：假的，用例往里放。 */
  const procs: Proc[] = []
  const io: ShipIO = {
    // 只有“origin 是哪个 GitHub 仓库”是假的，其余都是真 git。
    git: async (args, cwd) => args.join(' ') === 'remote get-url origin' ? 'https://github.com/owner/app.git\n' : raw(cwd ?? work, args),
    gh: async args => { gh.push(args); return args[0] === 'pr' && args[1] === 'list' ? JSON.stringify(options.prs ?? []) : args[0] === 'pr' && args[1] === 'create' ? 'https://github.com/owner/app/pull/9\n' : '' },
    check: async stages => { checks.push(stages); return options.check ?? 0 },
    say: line => { said.push(line) },
    // 废纸篓在临时目录里，不碰本机真的。
    discard: async path => { toTrash(path, join(root, 'trash')) },
    processes: async () => procs,
  }
  const git = (...args: string[]) => raw(work, args).trim()
  const onMain = (format = '%s') => raw(origin, ['log', `--format=${format}`, 'main']).trim().split('\n')
  const statuses = () => gh.filter(args => args[0] === 'api').map(args => ({ sha: args[1]!.split('/').at(-1), context: args.find(item => item.startsWith('context='))!.slice(8), description: args.find(item => item.startsWith('description='))!.slice(12) }))
  return { io, gh, said, checks, procs, write, commit, git, onMain, statuses, origin, raw, trash: join(root, 'trash') }
}

describe('bruma ship', () => {
  it('PR 交给交付：在 Claude Code 里让 agent 用 <pr-created> 写出链接，桌面应用才挂得到会话上；别处照常一句', () => {
    const url = 'https://github.com/o/r/pull/7'
    expect(handedNotice(url, true, { CLAUDECODE: '1' })).toContain(`<pr-created>${url}</pr-created>`)
    expect(handedNotice(url, undefined, { CLAUDECODE: '1' })).toContain('PR 已转成正式')
    expect(handedNotice(url, true, {})).toBe(`PR 已开出，交付接手（检查、审查、合并、发布）：${url}`)
  })

  it('小改动（没碰关键路径）：合成一个提交、跑检查、直接合入 main，记下检查通过和走的哪条路', async () => {
    const t = setup()
    t.git('switch', '-q', '-c', 'fix/small')
    t.write('src/a.ts', 'one\ntwo\n'); t.commit('fix: add a line')
    t.write('test/a.spec.ts', 'x\n'.repeat(200)); t.write('CHANGELOG.md', '- 补一行\n'); t.commit('test: cover the new line')
    const done = await ship(t.io)
    expect(done).toMatchObject({ kind: 'landed', base: 'main', publishes: true, lane: { lane: 'direct', files: 1, lines: 1 } })
    expect(t.said[0]).toBe('这次改动走直通：小改动：1 个文件 1 行，没碰关键路径')
    expect(t.checks).toEqual([['test']])
    expect(t.onMain()).toEqual(['fix: add a line', 'init'])
    expect(t.onMain('%b').join('\n')).toContain('- test: cover the new line')
    const landed = t.raw(t.origin, ['rev-parse', 'main']).trim()
    expect(t.statuses()).toEqual([
      { sha: landed, context: 'bruma/check', description: 'boxci test 通过（bruma ship）' },
      { sha: landed, context: LANE_STATUS, description: '直通：小改动：1 个文件 1 行，没碰关键路径' }])
    expect(t.git('rev-parse', 'main'), '本机的 main 顺手跟上').toBe(landed)
    expect(t.gh.some(args => args[0] === 'pr'), '不开 PR').toBe(false)
  })

  it('直通合入后顺手清掉这条分支：推过的远端分支删掉；在主目录里切回 main 并跟上；在 worktree 里把 worktree 挪进废纸篓', async () => {
    const t = setup()
    t.git('switch', '-q', '-c', 'fix/small')
    t.write('src/a.ts', 'one\ntwo\n'); t.commit('fix: add a line')
    t.git('push', '-q', '-u', 'origin', 'fix/small')
    const done = await ship(t.io)
    expect(done).toMatchObject({ kind: 'landed', cleaned: '已切回 main，分支 fix/small 删掉了' })
    expect(t.git('symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(t.git('rev-parse', 'HEAD')).toBe((done as { commit: string }).commit)
    expect(t.git('branch', '--list', 'fix/small')).toBe('')
    expect(t.raw(t.origin, ['branch', '--list', 'fix/small']).trim(), 'GitHub 上的分支也删了').toBe('')

    // 在仓库里的 worktree 里做的：合入后 worktree 和分支都没了，主目录（停在 main 上、干净）跟上了。
    const w = setup()
    w.git('worktree', 'add', '-q', '-b', 'fix/wt', '.worktrees/wt')
    const wt = w.git('rev-parse', '--show-toplevel') + '/.worktrees/wt'
    writeFileSync(join(wt, 'src', 'a.ts'), 'one\nthree\n')
    w.raw(wt, ['commit', '-q', '-am', 'fix: change made in a worktree'])
    // worktree 里有被忽略的本机文件：合入后不能跟着删没了。`.worktrees/` 本机靠全局忽略（hooks install 加的），这里自己写上，别的机器上也一样。
    writeFileSync(join(w.git('rev-parse', '--show-toplevel'), '.git', 'info', 'exclude'), '.env\n.worktrees/\n')
    writeFileSync(join(wt, '.env'), 'SECRET=1\n')
    const io = { ...w.io, git: async (args: string[], cwd?: string) => args.join(' ') === 'remote get-url origin' ? 'https://github.com/owner/app.git\n' : w.raw(cwd ?? wt, args) }
    const landed = await ship(io)
    expect(landed).toMatchObject({ kind: 'landed' })
    expect((landed as { cleaned: string }).cleaned).toContain('分支 fix/wt 删掉了，这个 worktree')
    expect(existsSync(wt)).toBe(false)
    expect(readFileSync(join(w.trash, readdirSync(w.trash)[0]!, '.env'), 'utf8'), '忽略的文件在废纸篓里找得回来').toBe('SECRET=1\n')
    expect(w.git('branch', '--list', 'fix/wt')).toBe('')
    expect(w.git('worktree', 'list').split('\n')).toHaveLength(1)
    expect(w.git('rev-parse', 'HEAD'), '主目录跟上了').toBe((landed as { commit: string }).commit)
    expect(w.onMain()).toEqual(['fix: change made in a worktree', 'init'])
  })

  it('直通合入后，worktree 里还有别的进程（会话的后台任务）就不挪走；ship 自己这条命令和跑它的会话不算', async () => {
    const t = setup()
    t.git('worktree', 'add', '-q', '-b', 'fix/busy', '.worktrees/busy')
    const wt = t.git('rev-parse', '--show-toplevel') + '/.worktrees/busy'
    writeFileSync(join(t.git('rev-parse', '--show-toplevel'), '.git', 'info', 'exclude'), '.worktrees/\n')
    writeFileSync(join(wt, 'src', 'a.ts'), 'one\nfour\n')
    t.raw(wt, ['commit', '-q', '-am', 'fix: change made in a busy worktree'])
    // 会话是在这个 worktree 里开的（herdr 窗口的 shell → agent → 这条命令的 shell → ship，管道里还有个 tail），agent 带着辅助进程：都在它里面，都不算。
    const at = (pid: number, pgid: number, ppid: number, command: string, cwd = wt): Proc => ({ pid, pgid, ppid, command, cwd })
    t.procs.push(at(200, 200, 1, 'zsh'), at(300, 300, 200, 'claude'), at(301, 300, 300, 'node'),
      at(400, 400, 300, 'zsh'), at(process.pid, 400, 400, 'node'), at(401, 400, 400, 'tail'), at(500, 500, 300, 'zsh', t.git('rev-parse', '--show-toplevel')))
    // 这个会话的后台任务（自成一组）在子目录里等着：算有人在用。
    t.procs.push(at(600, 600, 300, 'sleep', join(wt, 'src')))
    const io = { ...t.io, git: async (args: string[], cwd?: string) => args.join(' ') === 'remote get-url origin' ? 'https://github.com/owner/app.git\n' : t.raw(cwd ?? wt, args) }
    const landed = await ship(io)
    expect(landed).toMatchObject({ kind: 'landed', cleaned: `这个 worktree（${wt}）还有进程在用（sleep 600），没挪走、分支 fix/busy 也留着：它们用完了再清` })
    expect(t.onMain(), '改动照样合入了').toEqual(['fix: change made in a busy worktree', 'init'])
    expect(existsSync(wt)).toBe(true)
    expect(t.git('branch', '--list', 'fix/busy')).not.toBe('')

    // 后台任务结束了：再来一次同样的合入（另开一个 worktree），只剩 ship 自己那一摊，照常挪走。
    t.procs.splice(t.procs.findIndex(proc => proc.pid === 600), 1)
    t.git('worktree', 'add', '-q', '-b', 'fix/free', '.worktrees/free')
    const free = t.git('rev-parse', '--show-toplevel') + '/.worktrees/free'
    for (const proc of t.procs) if (proc.cwd === wt) proc.cwd = free
    writeFileSync(join(free, 'src', 'a.ts'), 'one\nfive\n')
    t.raw(free, ['commit', '-q', '-am', 'fix: change made in a free worktree'])
    const again = await ship({ ...io, git: async (args: string[], cwd?: string) => args.join(' ') === 'remote get-url origin' ? 'https://github.com/owner/app.git\n' : t.raw(cwd ?? free, args) })
    expect((again as { cleaned: string }).cleaned).toContain('分支 fix/free 删掉了，这个 worktree')
    expect(existsSync(free)).toBe(false)
  })

  it('只改文档：免检，不跑检查，直接合入', async () => {
    const t = setup()
    t.write('README.md', '# 练手\n\n说明\n'); t.commit('docs: explain usage')
    const done = await ship(t.io)
    expect(done).toMatchObject({ kind: 'landed', publishes: false, lane: { lane: 'docs' } })
    expect(t.checks).toEqual([])
    expect(t.onMain()[0]).toBe('docs: explain usage')
    expect(t.statuses().map(item => item.context)).toEqual([LANE_STATUS])
  })

  it('标题要英文的 Conventional Commits：直接合入的看合进去的提交标题，PR 看 PR 标题（已有的 PR 看它现在的）；不合规矩什么都不合、不开', async () => {
    const land = setup()
    land.git('switch', '-q', '-c', 'fix/small')
    land.write('src/a.ts', 'one\ntwo\n'); land.commit('修一行')
    await expect(ship(land.io)).rejects.toThrow('合入 main 的提交标题“修一行”用了中文')
    await expect(ship(land.io, { message: 'Fix a line' })).rejects.toThrow('不是 Conventional Commits 的写法')
    expect(land.onMain()).toEqual(['init'])
    expect(land.checks, '没跑检查').toEqual([])
    expect((await ship(land.io, { message: 'fix: add a line' })).kind).toBe('landed')
    expect(land.onMain()).toEqual(['fix: add a line', 'init'])

    const pr = setup()
    pr.git('switch', '-q', '-c', 'feat/pay')
    pr.write('src/pay/cost.ts', 'x\n'); pr.commit('feat: 计费')
    await expect(ship(pr.io, { bodyFile: '/tmp/说明.md' })).rejects.toThrow('PR 标题“feat: 计费”用了中文')
    expect(pr.gh.some(args => args[1] === 'create'), '没开').toBe(false)
    await ship(pr.io, { bodyFile: '/tmp/说明.md', title: 'feat: bill usage' })
    expect(pr.gh.at(-1)).toContain('feat: bill usage')

    // 已有的 PR 是规矩之前开的中文标题：要 --title，只给 --title 也改得上。
    const old = setup({ prs: [{ number: 7, isDraft: true, url: 'https://github.com/owner/app/pull/7', title: '加计费' }] })
    old.git('switch', '-q', '-c', 'feat/pay')
    old.write('src/pay/cost.ts', 'x\n'); old.commit('feat: bill usage')
    await expect(ship(old.io)).rejects.toThrow('PR 标题“加计费”用了中文')
    expect(await ship(old.io, { title: 'feat: bill usage' })).toMatchObject({ kind: 'handed', url: 'https://github.com/owner/app/pull/7' })
    expect(old.gh.find(args => args[1] === 'edit')).toEqual(['pr', 'edit', '7', '--repo', 'owner/app', '--title', 'feat: bill usage'])
  })

  it('碰了关键路径或改动不小：走完整流程，推分支、当场开 PR（没给说明就先要说明）；已经有草稿 PR 的更新说明、转正式；不直接合入', async () => {
    const none = setup()
    none.git('switch', '-q', '-c', 'feat/pay')
    none.write('src/pay/cost.ts', 'x\n'); none.commit('feat: bill usage')
    expect(await ship(none.io)).toMatchObject({ kind: 'needs-pr', branch: 'feat/pay', lane: { lane: 'full', reason: '碰了关键路径：src/pay/cost.ts' } })
    expect(none.raw(none.origin, ['branch', '--list', 'feat/pay']).trim()).toContain('feat/pay')
    expect(none.gh.some(args => args[1] === 'create'), '没给说明：不开').toBe(false)
    // 带上说明再跑：当场开出正式 PR，标题默认用第一个提交的。
    none.write('src/pay/tax.ts', 'x\n'); none.commit('feat: add tax')
    expect(await ship(none.io, { bodyFile: '/tmp/说明.md' })).toEqual({ kind: 'handed', repo: 'owner/app', branch: expect.any(String), opened: true, url: 'https://github.com/owner/app/pull/9', lane: expect.objectContaining({ lane: 'full' }) })
    expect(none.gh.at(-1)).toEqual(['pr', 'create', '--repo', 'owner/app', '--base', 'main', '--head', 'feat/pay', '--title', 'feat: bill usage', '--body-file', '/tmp/说明.md'])
    expect(none.onMain()).toEqual(['init'])

    // 点名走完整流程的小改动：标签在开的那一下就带上。
    const named = setup()
    named.git('switch', '-q', '-c', 'fix/small')
    named.write('src/a.ts', 'one\ntwo\n'); named.commit('fix: add a line')
    await ship(named.io, { full: true, bodyFile: '/tmp/说明.md', title: 'fix: add one line' })
    expect(named.gh.at(-1)).toEqual(['pr', 'create', '--repo', 'owner/app', '--base', 'main', '--head', 'fix/small', '--title', 'fix: add one line', '--body-file', '/tmp/说明.md', '--label', '完整流程'])

    const big = setup({ prs: [{ number: 7, isDraft: true, url: 'https://github.com/owner/app/pull/7' }] })
    big.git('switch', '-q', '-c', 'feat/big')
    big.write('src/b.ts', 'x\n'.repeat(31)); big.commit('feat: big change')
    expect(await ship(big.io, { bodyFile: '/tmp/说明.md' })).toEqual({ kind: 'handed', repo: 'owner/app', branch: expect.any(String), url: 'https://github.com/owner/app/pull/7', lane: expect.objectContaining({ lane: 'full' }) })
    expect(big.gh.filter(args => args[0] === 'pr').map(args => args.slice(0, 3).join(' '))).toEqual(['pr list --repo', 'pr edit 7', 'pr ready 7'])
    expect(big.gh.find(args => args[1] === 'edit')).toEqual(['pr', 'edit', '7', '--repo', 'owner/app', '--body-file', '/tmp/说明.md'])
    expect(big.checks, '完整流程的检查由交付跑').toEqual([])
    expect(big.onMain()).toEqual(['init'])

    const onMain = setup()
    onMain.write('src/pay/cost.ts', 'x\n'); onMain.commit('feat: bill usage')
    await expect(ship(onMain.io)).rejects.toThrow('先开分支')
  })

  it(`代码改动超过 ${BIG_LINES} 行（不算测试和文档）：先停下让拆，什么都不推；带上 --big 理由就照常开 PR，理由写进说明`, async () => {
    const big = setup()
    big.git('switch', '-q', '-c', 'feat/huge')
    big.write('src/pay/huge.ts', 'x\n'.repeat(BIG_LINES + 1)); big.write('test/huge.spec.ts', 'x\n'.repeat(2000)); big.write('ROADMAP.md', 'x\n'.repeat(2000))
    big.commit('feat: one big block')
    expect(await ship(big.io, { bodyFile: '/tmp/说明.md' })).toMatchObject({ kind: 'big', lines: BIG_LINES + 1, lane: { lane: 'full' } })
    expect(big.raw(big.origin, ['branch', '--list', 'feat/huge']).trim(), '没推').toBe('')
    expect(big.gh, '没开 PR').toEqual([])
    expect(await ship(big.io, { dry: true }), '--dry 也说出来').toMatchObject({ kind: 'big' })
    const body = join(mkdtempSync(join(tmpdir(), 'bruma-ship-body-')), '说明.md')
    writeFileSync(body, '## 为什么改\n\n一大块\n')
    expect(await ship(big.io, { bodyFile: body, big: '规则表和处置要一起上' })).toMatchObject({ kind: 'handed', opened: true })
    const created = big.gh.find(args => args[1] === 'create')!
    expect(created[created.indexOf('--body') + 1]).toBe(`## 为什么改\n\n一大块\n\n---\n改动较大（${BIG_LINES + 1} 行代码，不算测试和文档），没拆开的理由：规则表和处置要一起上\n`)

    // 已经有草稿 PR（返工后才超过）：只带 --big 不给说明，先要说明，不转正式；给了就把理由接在说明后面再转正式。
    const draft = setup({ prs: [{ number: 7, isDraft: true, url: 'https://github.com/owner/app/pull/7' }] })
    draft.git('switch', '-q', '-c', 'feat/grown')
    draft.write('src/grown.ts', 'x\n'.repeat(BIG_LINES + 5)); draft.commit('feat: keep growing')
    expect(await ship(draft.io, { big: '拆不开' })).toMatchObject({ kind: 'needs-pr', branch: 'feat/grown' })
    expect(draft.gh.filter(args => args[0] === 'pr' && args[1] !== 'list'), '没改说明、没转正式').toEqual([])
    expect(await ship(draft.io, { big: '拆不开', bodyFile: body })).toMatchObject({ kind: 'handed', url: 'https://github.com/owner/app/pull/7' })
    const edited = draft.gh.find(args => args[1] === 'edit')!
    expect(edited[edited.indexOf('--body') + 1]).toContain(`改动较大（${BIG_LINES + 5} 行代码，不算测试和文档），没拆开的理由：拆不开`)
    expect(draft.gh.at(-1)!.slice(0, 3)).toEqual(['pr', 'ready', '7'])

    // 测试、文档再多也不算；没超的照旧用说明文件。
    const fine = setup()
    fine.git('switch', '-q', '-c', 'feat/ok')
    fine.write('src/b.ts', 'x\n'.repeat(BIG_LINES)); fine.write('test/b.spec.ts', 'x\n'.repeat(5000)); fine.commit('feat: just fits')
    expect(await ship(fine.io, { bodyFile: '/tmp/说明.md', big: '用不上' })).toMatchObject({ kind: 'handed' })
    expect(fine.gh.find(args => args[1] === 'create')).toContain('--body-file')
  })

  it('检查没过：不合入；工作区有没提交的改动、没有新提交：不动', async () => {
    const failed = setup({ check: 1 })
    failed.git('switch', '-q', '-c', 'fix/x')
    failed.write('src/a.ts', 'broken\n'); failed.commit('fix: break it')
    await expect(ship(failed.io)).rejects.toThrow('检查没过（退出码 1），没有合入 main')
    expect(failed.onMain()).toEqual(['init'])
    expect(failed.statuses()).toEqual([])

    const dirty = setup()
    dirty.write('src/a.ts', 'dirty\n')
    await expect(ship(dirty.io)).rejects.toThrow(ShipError)
    await expect(ship(setup().io)).rejects.toThrow('没有要提交的改动')
  })

  it('main 在这期间动了：跟上最新的 main 再检查、合入；有冲突就停下说清楚，不留半截的 rebase', async () => {
    const t = setup()
    t.git('switch', '-q', '-c', 'fix/a')
    t.write('src/a.ts', 'one\ntwo\n'); t.commit('fix: mine')
    // 别人先把另一个文件推进了 main。
    t.git('switch', '-q', 'main'); t.write('src/other.ts', 'theirs\n'); t.commit('feat: theirs'); t.git('push', '-q', 'origin', 'main'); t.git('reset', '-q', '--hard', 'HEAD~1'); t.git('switch', '-q', 'fix/a')
    expect(await ship(t.io)).toMatchObject({ kind: 'landed' })
    expect(t.onMain()).toEqual(['fix: mine', 'feat: theirs', 'init'])

    const clash = setup()
    clash.git('switch', '-q', '-c', 'fix/a')
    clash.write('src/a.ts', 'mine\n'); clash.commit('fix: mine')
    clash.git('switch', '-q', 'main'); clash.write('src/a.ts', 'theirs\n'); clash.commit('fix: theirs'); clash.git('push', '-q', 'origin', 'main'); clash.git('reset', '-q', '--hard', 'HEAD~1'); clash.git('switch', '-q', 'fix/a')
    await expect(ship(clash.io)).rejects.toThrow('有冲突')
    expect(clash.git('status', '--porcelain')).toBe('')
    expect(clash.git('log', '-1', '--format=%s')).toBe('fix: mine')
    expect(clash.onMain()[0]).toBe('fix: theirs')
  })

  it('检查和合入的是同一个提交：检查的工夫别的会话往工作区里加了提交，就不合入（测的不一定是要合入的那个），让人确认后重跑', async () => {
    const t = setup()
    t.git('switch', '-q', '-c', 'fix/x')
    t.write('src/a.ts', 'one\ntwo\n'); t.commit('fix: the one to land')
    const check = t.io.check
    t.io.check = async stages => { t.write('src/a.ts', 'one\ntwo\nthree\n'); t.commit('fix: added during the check'); return check(stages) }
    await expect(ship(t.io)).rejects.toThrow('检查期间这个工作区多了提交')
    expect(t.onMain()).toEqual(['init'])
    expect(t.statuses()).toEqual([])
    // 没人再动了，重跑就合入（两个提交合成一个）。
    t.io.check = check
    const done = await ship(t.io)
    expect(done).toMatchObject({ kind: 'landed' })
    expect(t.raw(t.origin, ['rev-parse', 'main']).trim()).toBe((done as { commit: string }).commit)
    expect(t.statuses().every(item => item.sha === (done as { commit: string }).commit)).toBe(true)
  })

  it('分支里有合并提交（解冲突时另改了东西）、main 又动了：跟上 main 时不丢合并提交里的改动', async () => {
    const t = setup()
    t.git('switch', '-q', '-c', 'fix/a')
    t.write('src/a.ts', 'one\ntwo\n'); t.commit('fix: mine')
    const others = (file: string, message: string) => { t.git('switch', '-q', 'main'); t.git('reset', '-q', '--hard', 'origin/main'); t.write(file, 'theirs\n'); t.commit(message); t.git('push', '-q', 'origin', 'main'); t.git('switch', '-q', 'fix/a') }
    others('src/other.ts', 'feat: 别人的一')
    // 把 main 合进来，合并提交里顺手改了 c.ts（只记在合并提交里）。
    t.git('fetch', '-q', 'origin'); t.git('merge', '-q', '--no-commit', '--no-ff', 'origin/main')
    t.write('src/c.ts', 'merge-only\n'); t.commit('merge: 合 main，顺手改 c')
    others('src/third.ts', 'feat: 别人的二')
    expect(await ship(t.io)).toMatchObject({ kind: 'landed' })
    expect(t.raw(t.origin, ['show', 'main:src/c.ts'])).toBe('merge-only\n')
    expect(t.raw(t.origin, ['show', 'main:src/a.ts'])).toBe('one\ntwo\n')
    expect(t.onMain()).toEqual(['fix: mine', 'feat: 别人的二', 'feat: 别人的一', 'init'])
  })

  it('--dry 只算不做；--full 点名走完整流程（贴上标签，小改动的 PR 也照常审）', async () => {
    const dry = setup()
    dry.git('switch', '-q', '-c', 'fix/x'); dry.write('src/a.ts', 'two\n'); dry.commit('fix: x')
    expect(await ship(dry.io, { dry: true })).toMatchObject({ kind: 'dry', lane: { lane: 'direct' } })
    expect(dry.onMain()).toEqual(['init'])
    expect(dry.gh).toEqual([])

    const full = setup({ prs: [{ number: 3, isDraft: true, url: 'u' }] })
    full.git('switch', '-q', '-c', 'fix/x'); full.write('src/a.ts', 'two\n'); full.commit('fix: x')
    expect(await ship(full.io, { full: true })).toMatchObject({ kind: 'handed', lane: { lane: 'full' } })
    expect(full.said[0]).toContain('你点名走完整流程（按规则是直通')
    expect(full.gh.some(args => args.join(' ').includes(`pr edit 3 --repo owner/app --add-label ${FULL_LABEL}`))).toBe(true)
    expect(full.onMain()).toEqual(['init'])
  })

  it('中文路径、重命名：照样认得出关键路径（路径不被 git 转义；重命名是删旧加新，两头的路径都在）', async () => {
    const t = setup()
    t.write('src/pay/费用.ts', 'one\n'); t.write('src/pay/old.ts', 'a\nb\nc\nd\ne\n'); t.commit('feat: add the files'); t.git('push', '-q', 'origin', 'main')
    t.git('switch', '-q', '-c', 'fix/cn')
    t.write('src/pay/费用.ts', 'one\ntwo\n'); t.commit('fix: change one billing line')
    expect(await ship(t.io, { dry: true })).toMatchObject({ lane: { lane: 'full', reason: '碰了关键路径：src/pay/费用.ts' } })

    const moved = setup()
    moved.write('src/pay/old.ts', 'a\nb\nc\nd\ne\n'); moved.commit('feat: add the files'); moved.git('push', '-q', 'origin', 'main')
    moved.git('switch', '-q', '-c', 'chore/move')
    moved.git('mv', 'src/pay/old.ts', 'src/moved.ts'); moved.commit('chore: move it out')
    expect(await ship(moved.io, { dry: true })).toMatchObject({ lane: { lane: 'full' } })
    expect(moved.said[0]).toContain('碰了关键路径')

    // 别处的小文件改名：按删旧加新的行数算，够小就是小改动。
    const renamed = setup()
    renamed.git('switch', '-q', '-c', 'chore/rename')
    renamed.git('mv', 'src/a.ts', 'src/b.ts'); renamed.commit('chore: rename')
    expect(await ship(renamed.io, { dry: true })).toMatchObject({ lane: { lane: 'direct', files: 2, lines: 2 } })
  })

  it('--full 还没有 PR 时：先让它去开，再带着 --full 跑一次才转正式；不直接合入', async () => {
    const prs: { number: number; isDraft: boolean; url: string }[] = []
    const t = setup({ prs })
    t.git('switch', '-q', '-c', 'fix/x'); t.write('src/a.ts', 'two\n'); t.commit('fix: x')
    expect(await ship(t.io, { full: true })).toMatchObject({ kind: 'needs-pr', lane: { lane: 'full' } })
    prs.push({ number: 9, isDraft: true, url: 'u9' })
    expect(await ship(t.io, { full: true })).toMatchObject({ kind: 'handed', url: 'u9', lane: { lane: 'full' } })
    expect(t.gh.some(args => args.join(' ').includes(`pr edit 9 --repo owner/app --add-label ${FULL_LABEL}`))).toBe(true)
    expect(t.onMain()).toEqual(['init'])
  })

  it('规则读 main 上的那份：分支里把关键路径删掉也没用；main 上还没有项目配置就不让用', async () => {
    const t = setup()
    t.git('switch', '-q', '-c', 'fix/x')
    t.write('.bruma/project.yml', 'description: 练手\n'); t.write('src/pay/cost.ts', 'x\n'); t.commit('chore: loosen the rules and touch billing')
    expect(await ship(t.io, { dry: true })).toMatchObject({ lane: { lane: 'full' } })
    const bare = setup({ project: 'description: 练手\n' })
    bare.git('rm', '-q', '-r', '.bruma'); bare.commit('chore: drop the config'); bare.git('push', '-q', 'origin', 'main')
    bare.git('switch', '-q', '-c', 'fix/x'); bare.write('src/a.ts', 'two\n'); bare.commit('fix: x')
    await expect(ship(bare.io)).rejects.toThrow('还没有 .bruma/project.yml')
  })

  it('公开的仓库（装了推送前查私有词）：开 PR 前查标题、说明，有私有词什么都不推、不开；没装的不查', async () => {
    const home = mkdtempSync(join(tmpdir(), 'bruma-ship-home-'))
    mkdirSync(join(home, '.config', 'bruma'), { recursive: true })
    writeFileSync(join(home, '.config', 'bruma', 'private-words.txt'), 'secret-host\n')
    const leaky = join(home, 'leaky.md'), clean = join(home, 'clean.md')
    writeFileSync(leaky, '部署到 secret-host 上\n'); writeFileSync(clean, '计费\n')
    const saved = process.env.HOME
    process.env.HOME = home
    try {
      const plain = setup()
      plain.git('switch', '-q', '-c', 'feat/pay'); plain.write('src/pay/cost.ts', 'x\n'); plain.commit('feat: bill usage')
      expect(await ship(plain.io, { bodyFile: leaky }), '没装检查（私有仓库）的不查').toMatchObject({ kind: 'handed' })

      const pub = setup()
      const hook = join(pub.git('rev-parse', '--show-toplevel'), '.git', 'hooks', 'pre-push')
      writeFileSync(hook, hookScript(process.execPath, new URL('../../mac/hooks/private-words.mjs', import.meta.url).pathname)); chmodSync(hook, 0o755)
      pub.git('switch', '-q', '-c', 'feat/pay'); pub.write('src/pay/cost.ts', 'x\n'); pub.commit('feat: bill usage')
      await expect(ship(pub.io, { bodyFile: leaky })).rejects.toThrow(/PR 的标题或说明里有私有词[\s\S]*“secret-host”  部署到 secret-host 上/)
      await expect(ship(pub.io, { bodyFile: clean, title: 'feat: bill Secret-Host usage' })).rejects.toThrow(/“secret-host”  feat: bill Secret-Host usage/)
      expect(pub.raw(pub.origin, ['branch', '--list', 'feat/pay']).trim(), '分支没推').toBe('')
      expect(pub.gh.some(args => args[1] === 'create'), 'PR 没开').toBe(false)
      expect(await ship(pub.io, { bodyFile: clean })).toMatchObject({ kind: 'handed' })
    } finally { process.env.HOME = saved }
  })
})
