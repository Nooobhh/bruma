/** 切版本：升哪一段、版本说明怎么拼、manifest 怎么改是纯函数；读 tag、提交、打 tag、推送用真的 git（临时的裸仓库当 origin）。 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { VersionError, bumpLock, bumpPackage, cutRelease, planRelease, released } from '../../mac/executor/version.ts'

vi.setConfig({ testTimeout: 30_000 })

describe('升哪一段', () => {
  it('有 feat 升 MINOR、PATCH 清零；只有 fix、perf、revert 升 PATCH；别的类型和不是这种写法的标题不出版本', () => {
    expect(planRelease('0.3.5', ['fix: handle empty input', 'feat(ui): show usage by project'])!.version).toBe('0.4.0')
    expect(planRelease('0.3.5', ['fix: a', 'perf: b'])!.version).toBe('0.3.6')
    expect(planRelease('0.3.5', ['revert: feat: show usage'])!.version).toBe('0.3.6')
    expect(planRelease('0.3.5', ['docs: a', 'chore: release 0.3.5', 'test: c', 'refactor: d', 'build: e', 'ci: f', '修复登录', 'Merge branch x', 'ROADMAP：记一笔'])).toBeUndefined()
  })

  it('不兼容的（type 后带 !、正文里写 BREAKING CHANGE）升 MINOR，不自动升 MAJOR；正文写 Release-As 的按它出（比算出来的小、不比上一版大的不管）', () => {
    expect(planRelease('0.3.5', ['refactor!: drop the v1 API'])!.version).toBe('0.4.0')
    expect(planRelease('1.3.5', ['fix: rename the flag\n\nBREAKING CHANGE: --old is gone'])!.version).toBe('1.4.0')
    expect(planRelease('0.9.2', ['feat: go stable\n\nRelease-As: 1.0.0'])!.version).toBe('1.0.0')
    expect(planRelease('0.9.2', ['chore: prepare the stable release\n\nRelease-As: v1.0.0'])!.version, '只有 Release-As 也出').toBe('1.0.0')
    expect(planRelease('0.9.2', ['feat: x\n\nRelease-As: 0.9.3'])!.version, '比算出来的小').toBe('0.10.0')
    expect(planRelease('0.9.2', ['chore: x\n\nRelease-As: 0.9.2']), '不比上一版大').toBeUndefined()
  })

  it('发版指令只认正文里顶格的行：代码块里（``` 围起来的、缩进的）Release-As、BREAKING CHANGE 是示例，不算', () => {
    const example = 'fix: keep the release notes\n\nThe body quotes an example:\n\n```\nRelease-As: 3.0.0\nBREAKING CHANGE: gone\n```\n\n    Release-As: 3.0.0\n    BREAKING CHANGE: gone'
    expect(planRelease('1.2.3', [example])!.version).toBe('1.2.4')
    expect(planRelease('1.2.3', [example + '\n\nRelease-As: 2.0.0'])!.version, '代码块后面顶格写的照样算').toBe('2.0.0')
  })

  it('上一版是预发布的：x.y.z 还没正式发过，PATCH 发 x.y.z，MINOR 在 z 是 0 时发 x.y.0；Release-As 指定这个正式版照样出', () => {
    expect(planRelease('1.2.3-beta.1', ['fix: a'])!.version).toBe('1.2.3')
    expect(planRelease('1.2.3-beta.1', ['feat: a'])!.version).toBe('1.3.0')
    expect(planRelease('2.0.0-beta.1', ['feat: a'])!.version).toBe('2.0.0')
    expect(planRelease('2.0.0-beta.1', ['feat!: go stable\n\nRelease-As: 2.0.0'])!.version).toBe('2.0.0')
    expect(planRelease('1.9.4-rc.1', ['chore: x\n\nRelease-As: 1.9.4'])!.version, '只有 Release-As').toBe('1.9.4')
  })

  it('没有上一版：第一版是 0.1.0', () => {
    expect(planRelease(undefined, ['fix: a'])!.version).toBe('0.1.0')
    expect(planRelease(undefined, ['feat: a'])!.version).toBe('0.1.0')
    expect(planRelease(undefined, ['docs: a'])).toBeUndefined()
  })

  it('版本说明：不兼容的在最前，再按 Features、Fixes、Performance、Reverts 分节，旧的在前；scope 加粗；别的类型不进', () => {
    expect(planRelease('0.3.5', ['feat(sync): keep the cursor after a restart (#45)', 'fix: handle empty input', 'feat!: drop the v1 API', 'docs: explain usage', 'perf: cache the lookup'])!.notes)
      .toBe('### Breaking changes\n- drop the v1 API\n\n### Features\n- **sync:** keep the cursor after a restart (#45)\n\n### Fixes\n- handle empty input\n\n### Performance\n- cache the lookup')
    expect(planRelease('0.9.2', ['chore: x\n\nRelease-As: 1.0.0'])!.notes, '只有 Release-As 的').toBe('Release 1.0.0')
  })
})

describe('manifest', () => {
  it('package.json 只换 version 那一处，排版不动；没有 version 的不动', () => {
    const text = '{\n  "name": "app",\n  "version": "0.3.5",\n  "files": ["a", "b"],\n  "dependencies": { "x": "0.3.5" }\n}\n'
    expect(bumpPackage(text, '0.4.0')).toBe(text.replace('"version": "0.3.5"', '"version": "0.4.0"'))
    expect(bumpPackage('{ "name": "app" }\n', '0.4.0')).toBeUndefined()
    expect(() => bumpPackage('{ "config": { "version": "0.3.5" }, "version": "0.3.5" }', '0.4.0'), '换到了别处的 version').toThrow(VersionError)
  })

  it('package-lock.json 里本项目的两处跟着换，依赖的版本不动；排版不是 npm 那种的不敢改', () => {
    const lock = { name: 'app', version: '0.3.5', lockfileVersion: 3, packages: { '': { name: 'app', version: '0.3.5' }, 'node_modules/x': { version: '0.3.5' } } }
    const bumped = JSON.parse(bumpLock(JSON.stringify(lock, null, 2) + '\n', '0.4.0'))
    expect([bumped.version, bumped.packages[''].version, bumped.packages['node_modules/x'].version]).toEqual(['0.4.0', '0.4.0', '0.3.5'])
    expect(() => bumpLock(JSON.stringify(lock), '0.4.0')).toThrow(VersionError)
  })
})

it('认切版本的提交：标题是“chore: release x.y.z”（旧的“chore: 发布 x.y.z”也认）、只动了 CHANGELOG 和 manifest', () => {
  const files = (...names: string[]) => names.map(filename => ({ filename }))
  expect(released({ commit: { message: 'chore: release 0.4.0' }, files: files('CHANGELOG.md', 'package.json') })).toBe('0.4.0')
  expect(released({ commit: { message: 'chore: release 0.4.0' }, files: files('CHANGELOG.md', 'app.js') }), '带了代码').toBeUndefined()
  expect(released({ commit: { message: 'chore: 发布 0.4.0' }, files: files('CHANGELOG.md', 'package.json', 'package-lock.json') })).toBe('0.4.0')
  expect(released({ commit: { message: 'chore: 发布 0.4.0' }, files: files('CHANGELOG.md') })).toBe('0.4.0')
  expect(released({ commit: { message: 'chore: 发布 0.4.0' }, files: files('CHANGELOG.md', 'app.js') }), '带了代码').toBeUndefined()
  expect(released({ commit: { message: 'fix: 改了 CHANGELOG' }, files: files('CHANGELOG.md') }), '标题不对').toBeUndefined()
  expect(released({ commit: { message: 'chore: 发布 0.4.0' }, files: [] })).toBeUndefined()
  // 项目写了 delivery.version：版本号记在哪些文件里由它的命令定，只认标题。
  expect(released({ commit: { message: 'chore: 发布 0.4.0' }, files: files('CHANGELOG.md', 'Cargo.toml', 'src-tauri/tauri.conf.json') }, true)).toBe('0.4.0')
  expect(released({ commit: { message: 'fix: 改了 Cargo.toml' }, files: files('Cargo.toml') }, true)).toBeUndefined()
})

/**
 * 一个真的仓库：origin 是裸仓库，`work` 是你的检出，`deliver` 是交付用的检出（`work` 的 worktree、游离头，像执行方那样）。
 * 先有一个 init 提交，`tags` 打在它上面、只推到 origin（本机删掉，像本机还没拉下来）；再一个个提交 `commits`，最后一个是这次合并。
 */
function setup(files: Record<string, string>, history: { tags?: string[]; commits?: string[] } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-version-')))
  const origin = join(root, 'origin.git'), work = join(root, 'work'), deliver = join(root, 'deliver')
  const raw = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  mkdirSync(origin); raw(origin, ['init', '-q', '--bare'])
  mkdirSync(work); raw(work, ['init', '-q']); raw(work, ['remote', 'add', 'origin', origin])
  for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(work, name)), { recursive: true }); writeFileSync(join(work, name), text) }
  raw(work, ['add', '-A']); raw(work, ['commit', '-q', '-m', 'init']); raw(work, ['push', '-q', '-u', 'origin', 'main'])
  for (const tag of history.tags ?? ['v0.3.5']) { raw(work, ['tag', tag]); raw(work, ['push', '-q', 'origin', tag]); raw(work, ['tag', '-d', tag]) }
  ;(history.commits ?? ['fix: handle empty input']).forEach((message, index) => {
    writeFileSync(join(work, `change-${index}.txt`), message); raw(work, ['add', '-A']); raw(work, ['commit', '-q', '-m', message])
  })
  raw(work, ['push', '-q', 'origin', 'main'])
  const merge = raw(work, ['rev-parse', 'HEAD']).trim()
  raw(work, ['worktree', 'add', '-q', '--detach', deliver, merge])
  const git = async (args: string[]) => raw(root, args)
  const remote = (...args: string[]) => raw(origin, args).trim()
  /** 交付每一步之前都这样把检出对到要用的提交上。 */
  const reset = () => { raw(deliver, ['checkout', '-q', '--detach', '--force', merge]); raw(deliver, ['clean', '-fdx']) }
  /** 别处又往 main 推了一个提交。 */
  const pushMore = (name: string, text: string, message: string) => { writeFileSync(join(work, name), text); raw(work, ['add', '-A']); raw(work, ['commit', '-q', '-m', message]); raw(work, ['push', '-q', 'origin', 'main']) }
  return { root, work, deliver, merge, git, remote, reset, pushMore, raw }
}
const PACKAGE = '{\n  "name": "app",\n  "version": "0.3.5"\n}\n'
const LOCK = JSON.stringify({ name: 'app', version: '0.3.5', lockfileVersion: 3, packages: { '': { name: 'app', version: '0.3.5' } } }, null, 2) + '\n'

describe('切版本（真的 git）', () => {
  it('package.json、package-lock.json 改成新版本号，版本提交和带说明的 tag 一起推上默认分支；再来一次认得出已经切过，不重复切', async () => {
    const t = setup({ 'package.json': PACKAGE, 'package-lock.json': LOCK }, { commits: ['fix: handle empty input', 'feat(ui): show usage by project (#12)', 'docs: explain usage'] })
    const cut = await cutRelease(t.git, t.deliver, 'main', t.merge)

    const notes = '### Features\n- **ui:** show usage by project (#12)\n\n### Fixes\n- handle empty input'
    expect(cut).toEqual({ version: '0.4.0', commit: t.remote('rev-parse', 'refs/heads/main') })
    expect(t.remote('log', '--format=%s', '-2', 'main')).toBe('chore: release 0.4.0\ndocs: explain usage')
    expect(t.remote('show', '--format=', '--name-only', 'main').split('\n').sort()).toEqual(['package-lock.json', 'package.json'])
    expect(JSON.parse(t.remote('show', 'main:package.json')).version).toBe('0.4.0')
    expect(JSON.parse(t.remote('show', 'main:package-lock.json')).packages[''].version).toBe('0.4.0')
    // tag 打在版本提交上，带注释，说明里的 ### 标题留着。
    expect(t.remote('rev-parse', 'v0.4.0^{commit}')).toBe(cut!.commit)
    expect(t.remote('cat-file', '-t', 'v0.4.0')).toBe('tag')
    expect(t.remote('tag', '-l', '--format=%(contents)', 'v0.4.0')).toBe(notes)
    // 认得出自己切的提交。
    expect(released({ commit: { message: 'chore: release 0.4.0' }, files: t.remote('show', '--format=', '--name-only', 'main').split('\n').map(filename => ({ filename })) })).toBe('0.4.0')

    // 发布没成、下一轮再来：检出回到合并的那个提交，但 main 上已经有切好的版本提交。
    t.reset()
    expect(await cutRelease(t.git, t.deliver, 'main', t.merge)).toEqual({ version: '0.4.0', commit: cut!.commit })
    expect(t.remote('log', '--format=%s', '-2', 'main'), '没有再切一个').toBe('chore: release 0.4.0\ndocs: explain usage')
  })

  it('没有 manifest 的项目：不出版本提交，tag 打在合并提交上；再来一次认得出；只有 docs、chore 和不是这种写法的提交：什么都不动', async () => {
    const bare = setup({ 'app.js': '1\n' })
    expect(await cutRelease(bare.git, bare.deliver, 'main', bare.merge)).toEqual({ version: '0.3.6', commit: bare.merge })
    expect(bare.remote('tag', '-l', '--format=%(contents)', 'v0.3.6')).toBe('### Fixes\n- handle empty input')
    expect(bare.remote('rev-parse', 'refs/heads/main')).toBe(bare.merge)
    expect(bare.remote('rev-parse', 'v0.3.6^{commit}')).toBe(bare.merge)
    expect(await cutRelease(bare.git, bare.deliver, 'main', bare.merge)).toEqual({ version: '0.3.6', commit: bare.merge })

    const quiet = setup({ 'package.json': PACKAGE }, { commits: ['docs: explain usage', 'chore: bump deps', '修复登录'] })
    expect(await cutRelease(quiet.git, quiet.deliver, 'main', quiet.merge)).toBeUndefined()
    expect(quiet.remote('log', '--format=%s', '-1', 'main')).toBe('修复登录')
    expect(quiet.remote('tag')).toBe('v0.3.5')
  })

  it('上一版看 origin 上合并够得着的 vX.Y.Z 里最大的：本机才有的 tag、别的分支上的 tag 不算', async () => {
    const t = setup({ 'app.js': '1\n' }, { tags: ['v0.3.4', 'v0.3.5'] })
    // 本机有个上游的 tag（fork-api 那样），没推到 origin。
    t.raw(t.work, ['tag', 'v9.9.9'])
    // origin 上有个更大的 tag，打在别的分支上。
    t.raw(t.work, ['switch', '-q', '-c', 'side', 'HEAD~1']); writeFileSync(join(t.work, 'side.txt'), 'x'); t.raw(t.work, ['add', '-A']); t.raw(t.work, ['commit', '-q', '-m', 'feat: side'])
    t.raw(t.work, ['tag', 'v0.5.0']); t.raw(t.work, ['push', '-q', 'origin', 'v0.5.0']); t.raw(t.work, ['tag', '-d', 'v0.5.0'])
    expect(await cutRelease(t.git, t.deliver, 'main', t.merge)).toMatchObject({ version: '0.3.6' })
  })

  it('origin 上一个 tag 都没有：全部历史都算，第一版 0.1.0；有 v 开头的 tag 却没有 vX.Y.Z 的：版本号归项目自己那套，不切', async () => {
    // 上一次合并没切成（推不上去），这次合进来的只有 fix：上一次的 feat 也要算进来。
    const first = setup({ 'app.js': '1\n' }, { tags: [], commits: ['feat: an old feature', 'fix: this merge'] })
    expect(await cutRelease(first.git, first.deliver, 'main', first.merge)).toEqual({ version: '0.1.0', commit: first.merge })
    expect(first.remote('tag', '-l', '--format=%(contents)', 'v0.1.0')).toBe('### Features\n- an old feature\n\n### Fixes\n- this merge')

    const own = setup({ 'app.js': '1\n' }, { tags: ['v1.2.3-custom.1'], commits: ['feat: x'] })
    expect(await cutRelease(own.git, own.deliver, 'main', own.merge)).toBeUndefined()
    expect(own.remote('tag')).toBe('v1.2.3-custom.1')
  })

  it('版本号不比 package.json 写着的低：没打过 tag 的、写着预发布版本的、手动改得比 tag 高的，都从它往上升', async () => {
    const pkg = (version: string) => `{\n  "name": "app",\n  "version": "${version}"\n}\n`
    const declared = setup({ 'package.json': pkg('1.0.0') }, { tags: [], commits: ['feat: this merge'] })
    expect(await cutRelease(declared.git, declared.deliver, 'main', declared.merge)).toMatchObject({ version: '1.1.0' })
    expect(JSON.parse(declared.remote('show', 'main:package.json')).version).toBe('1.1.0')

    const pre = setup({ 'package.json': pkg('1.2.3-beta.1') }, { tags: [], commits: ['fix: this merge'] })
    expect(await cutRelease(pre.git, pre.deliver, 'main', pre.merge)).toMatchObject({ version: '1.2.3' })

    const beta = setup({ 'package.json': pkg('0.4.0-beta.1') }, { commits: ['fix: this merge'] })
    expect(await cutRelease(beta.git, beta.deliver, 'main', beta.merge)).toMatchObject({ version: '0.4.0' })

    const ahead = setup({ 'package.json': pkg('0.4.0') }, { commits: ['fix: this merge'] })
    expect(await cutRelease(ahead.git, ahead.deliver, 'main', ahead.merge)).toMatchObject({ version: '0.4.1' })

    const own = setup({ 'app.js': '1\n' }, { tags: ['v1.2.3-custom.1'], commits: ['feat: x'] })
    expect(await cutRelease(own.git, own.deliver, 'main', own.merge)).toBeUndefined()
    expect(own.remote('tag')).toBe('v1.2.3-custom.1')
  })

  it('项目自己改版本号文件的命令（delivery.version）：它改过的已跟踪文件一起进版本提交，顺手留下的新文件不进；什么都没改就只打 tag；命令出错就不切、不推', async () => {
    const files = { 'Cargo.toml': '[workspace.package]\nversion = "0.3.5"\n', 'Cargo.lock': '[[package]]\nname = "app"\nversion = "0.3.5"\n' }
    const t = setup(files, { commits: ['feat: x'] })
    const asked: string[] = []
    const cut = await cutRelease(t.git, t.deliver, 'main', t.merge, async version => {
      asked.push(version)
      for (const name of ['Cargo.toml', 'Cargo.lock']) writeFileSync(join(t.deliver, name), readFileSync(join(t.deliver, name), 'utf8').replace('0.3.5', version))
      writeFileSync(join(t.deliver, 'junk.tmp'), '命令顺手留下的')
    })
    expect(asked).toEqual(['0.4.0'])
    expect(cut).toMatchObject({ version: '0.4.0' })
    expect(t.remote('show', '--format=', '--name-only', 'main').split('\n').sort()).toEqual(['Cargo.lock', 'Cargo.toml'])
    expect(t.remote('show', 'main:Cargo.toml')).toContain('version = "0.4.0"')
    expect(t.remote('rev-parse', 'v0.4.0^{commit}')).toBe(cut!.commit)

    const idle = setup(files, { commits: ['feat: x'] })
    expect(await cutRelease(idle.git, idle.deliver, 'main', idle.merge, async () => {})).toMatchObject({ version: '0.4.0', commit: idle.merge })
    expect(idle.remote('rev-parse', 'refs/heads/main')).toBe(idle.merge)

    const broken = setup(files, { commits: ['feat: x'] })
    await expect(cutRelease(broken.git, broken.deliver, 'main', broken.merge, async () => { throw new Error('改版本号的命令失败（退出码 1）') })).rejects.toThrow('改版本号的命令失败')
    expect(broken.remote('rev-parse', 'refs/heads/main')).toBe(broken.merge)
    expect(broken.remote('tag')).toBe('v0.3.5')
  })

  it('版本号记在 Cargo.toml、pyproject.toml、Wails 的 build/config.yml 里、又没写 delivery.version 的项目：不切、不推 tag（推了 tag 会触发打包，包里的版本号却是旧的）', async () => {
    for (const manifest of ['Cargo.toml', 'pyproject.toml', 'build/config.yml']) {
      const t = setup({ [manifest]: 'version = "0.3.5"\n' })
      await expect(cutRelease(t.git, t.deliver, 'main', t.merge), manifest).rejects.toThrow(`版本号记在 ${manifest} 里`)
      expect(t.remote('tag')).toBe('v0.3.5')
    }
  })

  it('默认分支上已经有更新的提交：不切、不推，说清为什么', async () => {
    const t = setup({ 'package.json': PACKAGE })
    t.pushMore('app.js', '2\n', 'fix: later')
    await expect(cutRelease(t.git, t.deliver, 'main', t.merge)).rejects.toThrow('main 上已经有更新的提交')
    expect(t.remote('log', '--format=%s', '-2', 'main')).toBe('fix: later\nfix: handle empty input')
    expect(t.remote('tag')).toBe('v0.3.5')
  })

  it('上一回切好推上去的版本提交，这次算出来不出版本也接着用：切换前的旧交付按 CHANGELOG 给只有 refactor 的合并切过版本', async () => {
    const t = setup({ 'package.json': PACKAGE }, { commits: ['refactor: tidy'] })
    t.pushMore('package.json', PACKAGE.replace('0.3.5', '0.4.0'), 'chore: 发布 0.4.0')
    const old = t.remote('rev-parse', 'refs/heads/main')
    expect(await cutRelease(t.git, t.deliver, 'main', t.merge)).toEqual({ version: '0.4.0', commit: old })
  })

  it('合并提交也算：merge 方式合并时它的标题是 PR 标题，分支里的提交可能只有 chore', async () => {
    const t = setup({ 'app.js': '1\n' }, { commits: [] })
    t.raw(t.work, ['switch', '-q', '-c', 'topic']); writeFileSync(join(t.work, 'topic.txt'), 'x'); t.raw(t.work, ['add', '-A']); t.raw(t.work, ['commit', '-q', '-m', 'chore: wip'])
    t.raw(t.work, ['switch', '-q', 'main']); t.raw(t.work, ['merge', '-q', '--no-ff', '-m', 'feat: show usage (#3)', 'topic']); t.raw(t.work, ['push', '-q', 'origin', 'main'])
    const merge = t.raw(t.work, ['rev-parse', 'HEAD']).trim()
    t.raw(t.deliver, ['checkout', '-q', '--detach', merge])
    expect(await cutRelease(t.git, t.deliver, 'main', merge)).toEqual({ version: '0.4.0', commit: merge })
    expect(t.remote('tag', '-l', '--format=%(contents)', 'v0.4.0')).toBe('### Features\n- show usage (#3)')
  })

  it('本机已经有同名的 tag（从上游拉来的）：不覆盖、不删，这次切不成、不推', async () => {
    const t = setup({ 'app.js': '1\n' })
    t.raw(t.work, ['tag', 'v0.3.6', 'HEAD~1'])
    const upstream = t.raw(t.work, ['rev-parse', 'v0.3.6']).trim()
    await expect(cutRelease(t.git, t.deliver, 'main', t.merge)).rejects.toThrow('already exists')
    expect(t.raw(t.work, ['rev-parse', 'v0.3.6']).trim()).toBe(upstream)
    expect(t.remote('tag')).toBe('v0.3.5')
  })

  it('这个版本号的 tag 已经在了（打在别处）：分支和 tag 一起推不上去，默认分支不动，本机也不留 tag', async () => {
    const t = setup({ 'package.json': PACKAGE })
    t.raw(t.work, ['switch', '-q', '-c', 'side', 'HEAD~1']); writeFileSync(join(t.work, 'side.txt'), 'x'); t.raw(t.work, ['add', '-A']); t.raw(t.work, ['commit', '-q', '-m', 'side'])
    t.raw(t.work, ['tag', 'v0.3.6']); t.raw(t.work, ['push', '-q', 'origin', 'v0.3.6']); t.raw(t.work, ['tag', '-d', 'v0.3.6'])
    await expect(cutRelease(t.git, t.deliver, 'main', t.merge)).rejects.toThrow('版本 0.3.6 推不上 main')
    expect(t.remote('rev-parse', 'refs/heads/main')).toBe(t.merge)
    expect(t.raw(t.work, ['tag']).trim()).toBe('')
  })
})
