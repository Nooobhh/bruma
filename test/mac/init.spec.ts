/** bruma init：真的 git，假的 gh；目录都在临时目录里。 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { initProject } from '../../mac/cli/init.ts'
import { composeProjectFile, parseProjectFile } from '../../mac/executor/project.ts'
import { deliveryFrom } from '../../mac/executor/delivery.ts'
import { titleProblem } from '../../mac/hooks/guard.mjs'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** `login`：gh 登录的账号。 */
function setup(login = 'myname') {
  const projects = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-init-')))
  const remotes = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-init-remote-')))
  dirs.push(projects, remotes)
  const gh: string[][] = []
  const env = { PATH: process.env.PATH, HOME: projects, XDG_CONFIG_HOME: join(projects, '.config'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
  const exec = (command: string, args: string[], cwd: string) =>
    new Promise<string>((resolve, reject) => execFile(command, args, { cwd, encoding: 'utf8', env }, (error, out, err) => error ? reject(new Error(err || error.message)) : resolve(out)))
  const git = (cwd: string, ...args: string[]) => exec('git', args, cwd)
  /** “GitHub 上”的仓库：临时目录里的裸仓库。 */
  const bare = (name: string) => join(remotes, `${name}.git`)
  const run = async (command: string, args: string[], cwd: string) => {
    if (command !== 'gh') return exec(command, args, cwd)
    gh.push(args)
    if (args[0] === 'api') return `${login}\n`
    // gh repo create <名字> --source <目录> --remote origin [--push]：建在登录的账号下，一个空仓库（已经有了就用它）加成 origin
    const source = args[args.indexOf('--source') + 1]!
    const path = bare(args[2]!)
    if (!existsSync(path)) await exec('git', ['init', '-q', '--bare', '-b', 'main', path], remotes)
    await exec('git', ['remote', 'add', 'origin', path], source)
    if (args.includes('--push')) await exec('git', ['push', '-q', '-u', 'origin', 'HEAD'], source)
    return ''
  }
  return { projects, gh, run, git, bare }
}

describe('bruma init', () => {
  it('新目录：建 git、在 GitHub 上建私有仓库，project.yml、两份 README 作为 main 上的第一个提交推上去；CLAUDE.md、ROADMAP 只留本机', async () => {
    const { projects, gh, run, git, bare } = setup()
    const root = join(projects, 'new-app')
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'app.js'), 'console.log(1)\n')
    const { done } = await initProject({ cwd: root, projectsRoot: projects, owners: ['myname'], exclude: ['side-work'], description: '新项目', run })
    // 先问 gh 登录的是谁（在设置的 owners 里），建在它下面。
    expect(gh).toEqual([['api', 'user', '--jq', '.login'], ['repo', 'create', 'new-app', '--private', '--source', root, '--remote', 'origin']])
    // main 上一个提交，只有配置、两份 README 和 .gitignore；原有的代码不进去，留给第一个 PR；CLAUDE.md、ROADMAP 被忽略，不显示成未跟踪
    expect((await git(root, 'ls-tree', '-r', '--name-only', 'origin/main')).trim().split('\n').sort())
      .toEqual(['.bruma/project.yml', '.gitignore', 'README.md', 'README.zh-CN.md'])
    expect((await git(root, 'rev-list', '--count', 'main')).trim()).toBe('1')
    expect((await git(root, 'status', '--porcelain')).trim()).toBe('?? src/')
    // 提交信息照提交的规矩写
    const subject = (await git(root, 'log', '-1', '--format=%s')).trim()
    expect(subject).toBe('chore: set up bruma')
    expect(titleProblem(subject)).toBeNull()
    // 推上了“GitHub”，本机认得默认分支（ship、拦截读 origin/HEAD）
    expect((await git(bare('new-app'), 'rev-parse', 'main')).trim()).toBe((await git(root, 'rev-parse', 'HEAD')).trim())
    expect((await git(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).trim()).toBe('origin/main')
    expect(done.join('\n')).toContain('推上了 main')
    // CLAUDE.md、ROADMAP：标题是项目名、第二行一句话简介，ROADMAP 四段；README 两份互链，中文版的标语是这句说明；不再铺 CHANGELOG
    for (const doc of ['CLAUDE.md', 'ROADMAP.md']) expect(readFileSync(join(root, doc), 'utf8')).toMatch(/^# new-app\n> 新项目\n/)
    expect(readFileSync(join(root, 'ROADMAP.md'), 'utf8').match(/^## .+$/gm)).toEqual(['## 当前主线', '## Backlog', '## Bug', '## 长期目标'])
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toContain('<a href="README.zh-CN.md">简体中文</a>')
    expect(readFileSync(join(root, 'README.zh-CN.md'), 'utf8')).toContain('<b>新项目</b>')
    expect(readFileSync(join(root, 'README.zh-CN.md'), 'utf8')).toContain('<a href="README.md">English</a>')
    expect(existsSync(join(root, 'CHANGELOG.md'))).toBe(false)
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('CLAUDE.md\nROADMAP.md\ndocs/specs\n')
    expect(parseProjectFile(readFileSync(join(root, '.bruma', 'project.yml'), 'utf8'))).toMatchObject({ description: '新项目', stages: [], local: [] })
    // 末尾带着关键路径该列哪几类的说明（全是注释，不影响解析）；不上线的项目提示“没有就不用写”。
    const written = readFileSync(join(root, '.bruma', 'project.yml'), 'utf8')
    expect(written).toContain('# lanes:')
    expect(written).toContain('涉及钱和额度的')
    expect(parseProjectFile(written).lanes).toMatchObject({ critical: [], small: { lines: 30, files: 3 } })
    expect(done.join('\n')).toContain('没有就不用写，按默认规则走')
    // 照说明把 lanes 那几行的 # 去掉就是一份合法的配置。
    const filled = written.replace(/^# (lanes:)$/m, '$1').replace(/^#   (critical|docs|small): /gm, '  $1: ')
    expect(parseProjectFile(filled).lanes).toMatchObject({ critical: ['scripts/deploy.sh', 'src/billing/**'], docs: ['docs/**'], small: { lines: 30, files: 3 } })
  })

  it('新项目里已有的文件不盖掉：手写的 project.yml 照样推、说明取自它，.gitignore 补上只留本机的几项；分支不叫 main 的改成 main', async () => {
    const { projects, run, git } = setup()
    const root = join(projects, 'half')
    mkdirSync(join(root, '.bruma'), { recursive: true })
    await git(root, 'init', '-q', '-b', 'master')
    writeFileSync(join(root, '.bruma', 'project.yml'), 'description: 手写的说明\n')
    writeFileSync(join(root, 'README.md'), '# half\n> 自己写的\n')
    writeFileSync(join(root, '.gitignore'), 'node_modules/')
    writeFileSync(join(root, 'draft.js'), '1\n')
    await git(root, 'add', 'draft.js')
    const { done } = await initProject({ cwd: root, projectsRoot: projects, owners: ['myname'], exclude: ['side-work'], run })
    expect(readFileSync(join(root, '.bruma', 'project.yml'), 'utf8')).toBe('description: 手写的说明\n')
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('# half\n> 自己写的\n')
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toMatch(/^# half\n> 手写的说明\n/)
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('node_modules/\nCLAUDE.md\nROADMAP.md\ndocs/specs\n')
    expect((await git(root, 'branch', '--show-current')).trim()).toBe('main')
    const pushed = (await git(root, 'ls-tree', '-r', '--name-only', 'origin/main')).trim().split('\n')
    expect(pushed).toContain('README.md')
    expect(pushed, '只留本机的不进初始提交').not.toContain('CLAUDE.md')
    expect(pushed, '事先暂存的别的文件不进初始提交').not.toContain('draft.js')
    expect((await git(root, 'status', '--porcelain', 'draft.js')).trim()).toBe('A  draft.js')
    expect(done.join('\n')).toContain('已经有了，没动')
    expect(done.join('\n')).toContain('铺好了 README.zh-CN.md、CLAUDE.md、ROADMAP.md、.gitignore')
  })

  it('GitHub 上已经有分支的（之前推过功能分支）不推初始提交，照旧只写 project.yml', async () => {
    const { projects, run, git, bare } = setup()
    const other = join(projects, 'elsewhere')
    mkdirSync(other)
    await git(other, 'init', '-q', '-b', 'feat/x')
    writeFileSync(join(other, 'a.txt'), 'a\n')
    await git(other, 'add', '-A')
    await git(other, 'commit', '-qm', 'a')
    await git(other, 'init', '-q', '--bare', '-b', 'main', bare('stuck'))
    await git(other, 'push', '-q', bare('stuck'), 'feat/x')
    const root = join(projects, 'stuck')
    mkdirSync(root)
    const { done } = await initProject({ cwd: root, projectsRoot: projects, owners: ['myname'], exclude: ['side-work'], description: '卡住的', run })
    expect((await git(bare('stuck'), 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).trim()).toBe('feat/x')
    expect(existsSync(join(root, '.bruma', 'project.yml'))).toBe(true)
    expect(existsSync(join(root, 'CLAUDE.md'))).toBe(false)
    expect(done.join('\n')).toContain('接下来：开分支提交、开 PR')
  })

  it('初始提交推不上去：说清楚好了以后怎么补推', async () => {
    const { projects, run, git, bare } = setup()
    await git(projects, 'init', '-q', '--bare', '-b', 'main', bare('offline'))
    writeFileSync(join(bare('offline'), 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const root = join(projects, 'offline')
    mkdirSync(root)
    await expect(initProject({ cwd: root, projectsRoot: projects, owners: ['myname'], exclude: ['side-work'], description: '推不上去', run })).rejects.toThrow('git push -u origin main && git remote set-head origin main')
    expect((await git(root, 'rev-list', '--count', 'main')).trim()).toBe('1')
  })

  it('已有项目：旧的 .boxci.yml、delivery.yml 合进 project.yml（注释留着）后删掉；有提交的建仓库时一起推', async () => {
    const { projects, gh, run, git } = setup()
    const root = join(projects, 'old-app')
    mkdirSync(join(root, '.bruma'), { recursive: true })
    await git(root, 'init', '-q', '-b', 'main')
    writeFileSync(join(root, '.boxci.yml'), '# 放 InstaBox 跑\nenv:\n  PNPM: npx -y pnpm@10   # 钉死\nstages:\n  test:\n    - npm test\n')
    writeFileSync(join(root, '.bruma', 'delivery.yml'), '# 交付\ncheck: test\npublish: ./scripts/deploy.sh\n')
    await git(root, 'add', '-A')
    await git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init')
    const { done } = await initProject({ cwd: root, projectsRoot: projects, owners: ['myname'], exclude: ['side-work'], description: '老项目', run })
    expect(done.join('\n'), '要上线的项目提醒把发布脚本列进关键路径').toContain('这个项目要上线：照 .bruma/project.yml 末尾的说明把关键路径列进 lanes.critical，至少列上发布脚本')
    expect(gh.at(-1)).toContain('--push')
    const text = readFileSync(join(root, '.bruma', 'project.yml'), 'utf8')
    expect(text).toContain('# 放 InstaBox 跑')
    expect(text).toContain('# 钉死')
    expect(parse(text)).toEqual({ description: '老项目', env: { PNPM: 'npx -y pnpm@10' }, stages: { test: ['npm test'] }, delivery: { check: 'test', publish: './scripts/deploy.sh' } })
    expect(deliveryFrom('.bruma/project.yml', text)).toMatchObject({ check: ['test'], publish: './scripts/deploy.sh' })
    expect(existsSync(join(root, '.boxci.yml'))).toBe(false)
    expect(existsSync(join(root, 'CLAUDE.md')), '老项目不铺文档').toBe(false)
    expect(existsSync(join(root, '.bruma', 'delivery.yml'))).toBe(false)
  })

  it('不接的：~/Project 外、工作侧、别人的 origin；已经有 project.yml 的不动；没写说明的说清楚', async () => {
    const { projects, gh, run, git } = setup()
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-outside-')))
    dirs.push(outside)
    await expect(initProject({ cwd: outside, projectsRoot: projects, owners: ['myname'], exclude: ['side-work'], description: 'x', run })).rejects.toThrow('只给')
    mkdirSync(join(projects, 'side-work', 'kb'), { recursive: true })
    await expect(initProject({ cwd: join(projects, 'side-work', 'kb'), projectsRoot: projects, owners: ['myname'], exclude: ['side-work'], description: 'x', run })).rejects.toThrow('排除的目录')
    const fork = join(projects, 'fork')
    mkdirSync(fork)
    await git(fork, 'init', '-q')
    await git(fork, 'remote', 'add', 'origin', 'https://github.com/someone/fork.git')
    await expect(initProject({ cwd: fork, projectsRoot: projects, owners: ['myname'], exclude: ['side-work'], description: 'x', run })).rejects.toThrow('不是 myname 下的仓库')
    const mine = join(projects, 'mine')
    mkdirSync(mine)
    await git(mine, 'init', '-q')
    await git(mine, 'commit', '-q', '--allow-empty', '-m', 'init')
    await git(mine, 'remote', 'add', 'origin', 'git@github.com:myname/mine.git')
    await expect(initProject({ cwd: mine, projectsRoot: projects, owners: ['myname'], exclude: ['side-work'], run })).rejects.toThrow('--description')
    mkdirSync(join(mine, '.bruma'))
    writeFileSync(join(mine, '.bruma', 'project.yml'), 'description: 原样\n')
    const { done } = await initProject({ cwd: mine, projectsRoot: projects, owners: ['myname'], exclude: ['side-work'], run })
    expect(done.join('\n')).toContain('已经有了，没动')
    expect(readFileSync(join(mine, '.bruma', 'project.yml'), 'utf8')).toBe('description: 原样\n')
    expect(gh).toEqual([])
  })

  it('旧文件写错的当场报出来', () => {
    expect(() => composeProjectFile({ description: 'x', boxci: '- a\n- b\n' })).toThrow('.boxci.yml 最外层要是键值对')
    expect(() => composeProjectFile({ description: 'x', delivery: 'a: [\n' })).toThrow('不是合法的 YAML')
    expect(() => composeProjectFile({ description: 'x', boxci: 'oops: 1\n' })).toThrow('不认识 oops')
  })

  it('没有 origin、gh 登录的账号不在设置的 owners 里：不建库、不推，说清楚由你定建在哪', async () => {
    const { projects, gh, run, git } = setup('alice')
    const root = join(projects, 'side')
    mkdirSync(root)
    await git(root, 'init', '-q', '-b', 'main')
    await git(root, 'commit', '-q', '--allow-empty', '-m', 'init')
    await expect(initProject({ cwd: root, projectsRoot: projects, owners: ['Acme'], description: 'x', run })).rejects.toThrow('gh 登录的是 alice，不在设置的 owners（Acme）里')
    expect(gh).toEqual([['api', 'user', '--jq', '.login']])
    const { done } = await initProject({ cwd: root, projectsRoot: projects, owners: ['acme', 'Alice'], description: 'x', run })
    expect(done).toContain('在 GitHub 建了私有仓库 side，已推上去')
  })
})
