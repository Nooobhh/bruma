import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { discover } from '../../mac/executor/discover.ts'

const dirs: string[] = []
afterEach(() => {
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
