/** 推送前查私有词装在哪：项目根下用真的 git 仓库，GitHub 上哪些公开是假的；词表放在临时 HOME 里。 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { installPushChecks, removePushChecks, type PushCheckIO } from '../../mac/cli/push-check.ts'
import { MARKER, hookScript } from '../../mac/hooks/private-words.mjs'

// 每个用例要建好几个真的 git 仓库；和别的测试文件一起跑时机器忙，默认的 5 秒不够。
vi.setConfig({ testTimeout: 30_000 })

function setup(options: { publics?: string[]; words?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-push-check-')))
  const home = join(root, 'home'), projects = join(root, 'Project')
  mkdirSync(join(home, '.config', 'bruma'), { recursive: true })
  if (options.words !== false) writeFileSync(join(home, '.config', 'bruma', 'private-words.txt'), 'secret-host\n')
  const repo = (dir: string, origin: string) => {
    const at = join(projects, dir); mkdirSync(at, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: at }); execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: at })
    return at
  }
  const dirs = {
    pub: repo('pub', 'https://github.com/owner/pub.git'),
    nested: repo('group/app', 'git@github.com:owner/app.git'),
    priv: repo('priv', 'https://github.com/owner/priv.git'),
    foreign: repo('foreign', 'https://github.com/owner/foreign.git'),
    husky: repo('husky', 'https://github.com/owner/husky.git'),
    theirs: repo('theirs', 'https://github.com/someone/theirs.git'),
    // 在 GitHub 上改过名，本机 origin 还是旧名字（推送靠 GitHub 的重定向照常能用）。
    renamed: repo('renamed', 'https://github.com/owner/renamed-old.git'),
    moved: repo('moved', 'https://github.com/owner/moved-old.git'),
  }
  execFileSync('git', ['config', 'core.hooksPath', '.husky'], { cwd: dirs.husky })
  writeFileSync(join(dirs.foreign, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho mine\n')
  const asked: string[] = []
  const io: PushCheckIO = {
    home, settings: { projects, owners: ['owner'], exclude: [] }, node: '/opt/node', script: '/opt/private-words.mjs',
    git: async (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }),
    // GitHub 认改过的名字：旧名字问过去，回的是改名后的那个仓库。
    visibility: async repo => { asked.push(repo); if (!options.publics) throw new Error('gh: not logged in'); const at = RENAMED[repo.toLowerCase()] ?? repo; return options.publics.some(item => item.toLowerCase() === at.toLowerCase()) ? 'public' : 'private' },
  }
  const hook = (dir: string) => join(dir, '.git', 'hooks', 'pre-push')
  const installed = (dir: string) => existsSync(hook(dir)) && readFileSync(hook(dir), 'utf8').includes(MARKER)
  return { io, dirs, home, hook, installed, asked }
}
const PUBLICS = ['Owner/Pub', 'owner/app', 'owner/foreign', 'owner/husky', 'owner/renamed-new', 'owner/moved-new']
const RENAMED: Record<string, string> = { 'owner/renamed-old': 'owner/renamed-new', 'owner/moved-old': 'owner/moved-new' }

describe('推送前查私有词装在哪', () => {
  it('只装进 GitHub 上公开的仓库（往下两层也算）；不再公开的摘掉；别人的 pre-push、自己设了 hooksPath 的不动；不是你账号下的不管；按仓库问 GitHub，改过名的也认', async () => {
    const t = setup({ publics: PUBLICS })
    writeFileSync(t.hook(t.dirs.priv), hookScript('/old/node', '/old/script'))
    writeFileSync(t.hook(t.dirs.renamed), hookScript('/old/node', '/old/script'))
    const done = await installPushChecks(t.io)
    expect(t.installed(t.dirs.pub)).toBe(true)
    expect(readFileSync(t.hook(t.dirs.pub), 'utf8')).toBe(hookScript('/opt/node', '/opt/private-words.mjs'))
    expect(t.installed(t.dirs.nested)).toBe(true)
    expect(existsSync(t.hook(t.dirs.priv)), '不再公开的摘掉').toBe(false)
    expect(readFileSync(t.hook(t.dirs.foreign), 'utf8'), '别人的 pre-push 不动').toBe('#!/bin/sh\necho mine\n')
    expect(existsSync(t.hook(t.dirs.husky))).toBe(false)
    expect(existsSync(t.hook(t.dirs.theirs))).toBe(false)
    expect(t.installed(t.dirs.renamed), '改过名、仍然公开的不摘').toBe(true)
    expect(t.installed(t.dirs.moved), '改过名、仍然公开的照装').toBe(true)
    expect(t.asked).not.toContain('someone/theirs')
    expect(done).toEqual(expect.arrayContaining([
      'owner/pub 是公开的，装上了推送前查私有词', 'owner/app 是公开的，装上了推送前查私有词', 'owner/priv 不再公开，摘掉了推送前检查',
      expect.stringMatching(/owner\/foreign 是公开的，但已经有自己的 pre-push/), expect.stringMatching(/owner\/husky 是公开的，但它用自己的 core\.hooksPath/)]))
    expect(await installPushChecks(t.io), '再装一遍：已经装好的不再说').not.toEqual(expect.arrayContaining([expect.stringMatching(/装上了/)]))
  })

  it('没有词表：公开的不新装、说一声；已经装着的留着（推送会被拦下，等于缺词表不让推）', async () => {
    const t = setup({ publics: PUBLICS, words: false })
    writeFileSync(t.hook(t.dirs.pub), hookScript('/opt/node', '/opt/private-words.mjs'))
    const done = await installPushChecks(t.io)
    expect(t.installed(t.dirs.pub)).toBe(true)
    expect(t.installed(t.dirs.nested)).toBe(false)
    expect(done).toEqual(expect.arrayContaining([expect.stringMatching(/owner\/pub 是公开的，词表 .* 却不见了/), expect.stringMatching(/owner\/app 是公开的，没有词表/)]))
  })

  it('查不到哪些公开（gh 没登录、断网）：什么都不动，说一声', async () => {
    const t = setup()
    writeFileSync(t.hook(t.dirs.priv), hookScript('/opt/node', '/opt/private-words.mjs'))
    const done = await installPushChecks(t.io)
    expect(t.installed(t.dirs.priv), '装着的不摘').toBe(true)
    expect(t.installed(t.dirs.pub)).toBe(false)
    expect(done).toEqual(expect.arrayContaining([expect.stringMatching(/查不到 owner\/pub 在 GitHub 上公不公开（gh: not logged in），它的推送前检查没动/)]))
  })

  it('bruma hooks remove：bruma 装的都摘掉，别人的不动，不问 GitHub', async () => {
    const t = setup({ publics: PUBLICS })
    await installPushChecks(t.io)
    t.asked.length = 0
    await removePushChecks(t.io)
    expect(t.installed(t.dirs.pub)).toBe(false)
    expect(t.installed(t.dirs.nested)).toBe(false)
    expect(existsSync(t.hook(t.dirs.foreign))).toBe(true)
    expect(t.asked).toEqual([])
    rmSync(t.home, { recursive: true })
  })
})
