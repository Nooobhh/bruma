/** 项目登记：执行方扫本机带 project.yml 的项目报给中台，中台和 hub.yml 里写的合起来用。 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { discover } from '../../mac/executor/discover.ts'
import { Executor } from '../../mac/executor/mac.ts'
import { fixedJudge } from '../../server/hub/config.ts'
import { Hub } from '../../server/hub/hub.ts'
import { startServer, type Running } from '../../server/hub/server.ts'
import { SqliteStore } from '../../server/hub/sqlite.ts'
import type { Project } from '../../server/hub/projects.ts'

const me = { source: 'alma', id: 'me' }
const judge = fixedJudge({ project: null, mode: 'herdr' })
const dirs: string[] = []
let running: Running | undefined
afterEach(async () => {
  await running?.close(); running = undefined
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 一个假的 ~/Project：每个仓库只要有 .git 目录；origin 由测试给。 */
function workspace(repos: Record<string, string | undefined>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-projects-')))
  dirs.push(root)
  for (const [path, config] of Object.entries(repos)) {
    mkdirSync(join(root, path, '.git'), { recursive: true })
    if (config !== undefined) { mkdirSync(join(root, path, '.bruma')); writeFileSync(join(root, path, '.bruma', 'project.yml'), config) }
  }
  return root
}

describe('扫本机的项目', () => {
  it('没有非空 delivery 时仍登记项目，显式 delivery 才随上报状态启用', async () => {
    const root = workspace({ app: 'description: 应用\nstages: { test: [npm test] }\n', enabled: 'description: 启用\ndelivery: { merge: squash }\n', empty: 'description: 空配置\ndelivery: {}\n' })
    const { projects } = await discover(root, async dir => `https://github.com/myname/${dir.split('/').at(-1)}.git`, undefined, { owners: ['myname'], exclude: [] })
    expect(Object.fromEntries(projects.map(item => [item.name, item.delivery]))).toEqual({ app: undefined, enabled: true, empty: undefined })
  })

  it('两层以内、origin 指向 myname、放了 project.yml 的才报；工作侧、别人的仓库、没放配置的不报；写错的说出来', async () => {
    const root = workspace({
      acme: 'description: 网关\nagent: codex\ndelivery: { merge: squash }\n',
      'group/shop-bot': 'description: 店铺机器人\n',
      'side-work/app': 'description: 工作侧\n',
      fork: 'description: 别人的仓库\n',
      plain: undefined,
      broken: 'stages: [x]\n',
      named: 'name: my-blog\ndescription: 博客\n',
    })
    // 主仓库旁边的 worktree：.git 是个文件，和主仓库是同一个项目，不另报。
    mkdirSync(join(root, 'acme-fix', '.bruma'), { recursive: true })
    writeFileSync(join(root, 'acme-fix', '.git'), 'gitdir: ../acme/.git/worktrees/fix\n')
    writeFileSync(join(root, 'acme-fix', '.bruma', 'project.yml'), 'description: 网关\n')
    const origins: Record<string, string> = { fork: 'https://github.com/someone/fork.git', 'acme-fix': 'git@github.com:myname/acme.git' }
    const { projects, problems } = await discover(root, async dir => origins[dir.slice(root.length + 1)] ?? `git@github.com:myname/${dir.split('/').at(-1)}.git`, undefined, { owners: ['myname'], exclude: ['side-work'] })
    expect(projects.map(item => item.name).sort()).toEqual(['acme', 'group/shop-bot', 'my-blog'])
    expect(projects.find(item => item.name === 'acme')).toEqual({ name: 'acme', description: '网关', path: join(root, 'acme'), repo: 'myname/acme', agent: 'codex', delivery: true })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('broken 的 .bruma/project.yml')
  })
})

describe('中台认得的项目', () => {
  const written: Project[] = [
    { name: 'acme', description: '旧说明', host: 'mac', path: '/old', repo: 'myname/acme' },
    { name: 'fork-api', description: '分叉', host: 'mac', path: '/p/fork-api' },
  ]

  it('报上来的为准，hub.yml 里写的只补报上来没有的；重启后还在', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'bruma-projects-db-')), 'hub.db')
    dirs.push(join(file, '..'))
    let store = new SqliteStore(file)
    const hub = new Hub({ owner: me, projects: written, judge, store })
    hub.reportProjects('mac', [{ name: 'acme', description: '新说明', host: '随便写', path: '/p/acme', repo: 'myname/acme' }])
    expect(hub.projects.map(item => [item.name, item.description, item.host])).toEqual([['acme', '新说明', 'mac'], ['fork-api', '分叉', 'mac']])
    store.close()
    store = new SqliteStore(file)
    expect(new Hub({ owner: me, projects: [], judge, store }).projects.map(item => item.name)).toEqual(['acme'])
    store.close()
  })

  it('执行方报上来就能用：研判认得、执行方盯得到它的仓库；报了重复的、少了字段的不收', async () => {
    const hub = new Hub({ owner: me, projects: written, judge })
    running = await startServer(hub, { port: 0, tickMs: 60_000, onError: error => { throw error } })
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${running!.port}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: response.status, body: await response.json() as any }
    }
    const reported = await call('POST', '/projects', { host: 'mac', projects: [{ name: 'my-site', description: '个人站', path: '/p/my-site', repo: 'myname/my-site', extra: '放过' }] })
    expect(reported.body.projects).toEqual(['my-site', 'acme', 'fork-api'])
    expect((await call('GET', '/projects?host=mac')).body.projects.map((item: any) => item.repo)).toEqual(['myname/my-site', 'myname/acme'])
    expect((await call('POST', '/requests', { text: '改一下首页', project: 'my-site' })).status).toBe(200)
    expect((await call('POST', '/projects', { host: 'mac', projects: [{ name: 'a', description: 'x', path: '/a' }, { name: 'a', description: 'y', path: '/b' }] })).status).toBe(400)
    expect((await call('POST', '/projects', { host: 'mac', projects: [{ name: 'a', path: '/a' }] })).status).toBe(400)
    expect(hub.projects.map(item => item.name)).toEqual(['my-site', 'acme', 'fork-api'])
  })

  it('执行方：读默认分支上的配置（本机检出停在哪都不管，默认分支另设的读它），每个仓库 10 分钟内只拉一次 main；有变化才报；不给扫描目录就不扫', async () => {
    const root = workspace({ acme: 'description: 工作区里的旧说明\n', 'feature-only': 'description: 只在功能分支上\n', 'fork-api': undefined })
    const posted: unknown[] = []
    const send = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/projects') && init?.method === 'POST') posted.push(JSON.parse(String(init.body)))
      return new Response(JSON.stringify({ projects: [] }))
    }) as typeof fetch
    /** origin/main 上的 project.yml，按仓库目录名。 */
    const main: Record<string, string> = { acme: 'description: 网关\n', 'fork-api': 'description: 分叉\n' }
    const fetches: string[] = []
    /** GitHub 上设的默认分支：fork-api 另设成了 me。 */
    const defaults: Record<string, string> = { acme: 'main', 'fork-api': 'me' }
    const run = async (_command: string, args: string[]) => {
      const name = args[1]!.split('/').at(-1)!
      if (args.includes('get-url')) return `https://github.com/myname/${name}.git`
      if (args.includes('set-head')) return ''
      if (args.includes('rev-parse')) return `origin/${defaults[name] ?? 'main'}\n`
      if (args.includes('fetch')) { fetches.push(`${name}@${args.at(-1)}`); return '' }
      if (args.includes('show')) {
        if (args.at(-1) !== 'origin/HEAD:.bruma/project.yml') throw new Error(`读错了地方：${args.at(-1)}`)
        if (main[name] === undefined) throw new Error('fatal: path does not exist'); return main[name]!
      }
      throw new Error(`没想到的命令 ${args.join(' ')}`)
    }
    const make = (projectsRoot?: string) => new Executor({ hub: 'http://hub', alma: 'http://alma', worker: 'mac-1', host: 'mac', workRoot: root, send, log: () => {},
      run, ...(projectsRoot ? { projectsRoot, owners: ['myname'], exclude: ['side-work'] } : {}) })
    const executor = make(root)
    await executor.discover()
    await executor.discover()
    expect(posted).toEqual([{ host: 'mac', projects: [
      { name: 'acme', description: '网关', path: join(root, 'acme'), repo: 'myname/acme' },
      { name: 'fork-api', description: '分叉', path: join(root, 'fork-api'), repo: 'myname/fork-api' },
    ] }])
    // 拉的是各自的默认分支：fork-api 的是 me。
    expect(fetches.sort()).toEqual(['acme@main', 'feature-only@main', 'fork-api@me'])
    main.acme = 'description: API 网关\n'
    await executor.discover()
    expect(posted).toHaveLength(2)
    await make().discover()
    expect(posted).toHaveLength(2)
  })

  it('执行方按解析后的设置扫：项目根写成 ~ 开头、是软链都认，排除的目录用链接路径写的也排除', async () => {
    const disk = workspace({ app: 'description: 应用\n', 'work/tool': 'description: 工作侧\n' })
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-projects-home-')))
    dirs.push(home)
    symlinkSync(disk, join(home, 'code'))
    const posted: { projects: { name: string; path: string }[] }[] = []
    const send = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/projects') && init?.method === 'POST') posted.push(JSON.parse(String(init.body)))
      return new Response(JSON.stringify({ projects: [] }))
    }) as typeof fetch
    const run = async (_command: string, args: string[]) =>
      args.includes('get-url') ? `https://github.com/myname/${args[1]!.split('/').at(-1)}.git` : args.includes('rev-parse') ? 'origin/main\n' : args.includes('show') ? 'description: 应用\n' : ''
    const before = process.env.HOME
    process.env.HOME = home
    try {
      await new Executor({ hub: 'http://hub', alma: 'http://alma', worker: 'mac-1', host: 'mac', workRoot: home, send, log: () => {}, run,
        projectsRoot: '~/code', owners: ['myname'], exclude: [join(home, 'code', 'work')] }).discover()
    } finally { process.env.HOME = before }
    expect(posted.map(item => item.projects.map(project => [project.name, project.path]))).toEqual([[['app', join(disk, 'app')]]])
  })
})
