/**
 * 版本号：每次交付出一个版本。合并后、发布前，看上一个版本 tag 以来合进默认分支的提交（英文 Conventional Commits，12-06 定）：
 *   有 feat 或不兼容的（`feat!:`、正文里 `BREAKING CHANGE:`）→ MINOR；只有 fix、perf、revert → PATCH；
 *   别的（docs、chore、test、refactor…）和不是这种写法的标题不出版本。MAJOR 不自动升：用户说了才升，那次的提交正文里写一行 `Release-As: x.y.z`。
 * 版本说明由这些提交的标题拼成，写进带注释的 tag（GitHub Release 由 cd-publish.mjs 跟着建）。CHANGELOG 不再碰。
 * manifest（package.json）改成同一个号就出一个版本提交，tag 打在它上面、一起推上默认分支，接着发布的就是它；没有要改的，tag 打在合并提交上。
 * 版本号还记在别处的项目（Cargo.toml、tauri.conf.json、锁文件）在 project.yml 里写 `delivery.version`：一条改这些文件的命令，
 * 拿得到 `BRUMA_VERSION`；它改了什么就一起提交什么。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 切版本的提交只会动这几个文件；CHANGELOG.md 是 12-06 之前的版本提交还会改的，认旧提交用。 */
export const RELEASE_FILES = ['package.json', 'package-lock.json', 'CHANGELOG.md']
/** 这些 manifest 里也记着版本号，这里不会改：项目没写 `delivery.version` 就不切，免得 tag 和打出来的包对不上版本。`build/config.yml` 是 Wails 的。 */
const UNSUPPORTED = ['Cargo.toml', 'pyproject.toml', 'build/config.yml']
/** 版本提交的标题：12-06 起写英文，之前的“chore: 发布 x.y.z”照样认。 */
const SUBJECT = /^chore: (?:release|发布) (\d+\.\d+\.\d+)$/
const TAG = /^v(\d+)\.(\d+)\.(\d+)$/
/** 提交标题 `type(scope)!: summary`，和 guard.mjs 查的是同一种写法。 */
const TITLE = /^(\w+)(?:\(([^)]*)\))?(!)?: (.+)$/
/** 版本说明分这几节：哪类提交进哪节、升哪一段。不在这里的类型不出版本、不进说明（不兼容的除外）。 */
const SECTIONS = [{ type: 'feat', title: 'Features', minor: true }, { type: 'fix', title: 'Fixes' }, { type: 'perf', title: 'Performance' }, { type: 'revert', title: 'Reverts' }]

export class VersionError extends Error {}

/**
 * 这个提交是不是交付切版本推上来的：标题是“chore: release x.y.z”（旧的是“chore: 发布 x.y.z”），只动了 CHANGELOG 和 manifest。是就返回版本号。
 * `custom`：项目写了 `delivery.version`，版本号记在哪些文件里由它的命令定，这里只认标题。
 */
export function released(commit: { commit?: { message?: string }; files?: { filename: string }[] }, custom = false): string | undefined {
  const version = SUBJECT.exec(String(commit.commit?.message ?? '').split('\n')[0]!)?.[1]
  const files = commit.files ?? []
  return version && files.length > 0 && (custom || files.every(file => RELEASE_FILES.includes(file.filename))) ? version : undefined
}

/** 第四位正式版是 1、预发布是 0：1.2.3-beta.1 比 1.2.3 小，1.2.3 还没正式发过。 */
type Version = [number, number, number, number]
const versionOf = (text: string): Version | undefined => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[^+]*)?(?:\+.*)?$/.exec(text)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ? 0 : 1] : undefined
}
const compare = (a: Version, b: Version) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]

/**
 * 按提交算下一个版本和版本说明。`previous` 是上一个版本号（可以是预发布的，没有就是第一版 0.1.0），`messages` 是要归进这一版的提交的完整信息，旧的在前。
 * 没有要发的（没有 feat、fix 这类提交，也没有比上一版大的 Release-As）是 undefined。
 */
export function planRelease(previous: string | undefined, messages: string[]): { version: string; notes: string } | undefined {
  const last = previous === undefined ? undefined : versionOf(previous)
  const breaking: string[] = [], sections = new Map<string, string[]>()
  let minor = false, patch = false, pinned: Version | undefined
  for (const message of messages) {
    const [title = '', ...lines] = message.trim().split('\n')
    // 发版指令（Release-As、BREAKING CHANGE）只认正文里顶格写的行：代码块里（``` 围起来的、缩进的）是示例，不算。
    const body: string[] = []
    let fenced = false
    for (const line of lines) if (/^\s*(```|~~~)/.test(line)) fenced = !fenced; else if (!fenced) body.push(line)
    for (const line of body) {
      const as = /^Release-As:\s*(v?\d+\.\d+\.\d+)\s*$/i.exec(line)
      const version = as ? versionOf(as[1]!) : undefined
      if (version && (!pinned || compare(version, pinned) > 0)) pinned = version
    }
    const parsed = TITLE.exec(title.trim())
    if (!parsed) continue
    const [, type, scope, bang, summary] = parsed
    const line = `- ${scope ? `**${scope}:** ` : ''}${summary!.trim()}`
    const section = SECTIONS.find(item => item.type === type)
    if (bang || body.some(text => /^BREAKING[ -]CHANGE:/.test(text))) { breaking.push(line); minor = true; continue }
    if (!section) continue
    sections.set(section.title, [...sections.get(section.title) ?? [], line])
    if (section.minor) minor = true; else patch = true
  }
  // 从预发布的往上升：x.y.z 还没发过，PATCH 就发 x.y.z；MINOR 在 z 是 0 时发 x.y.0，不然 x.(y+1).0。
  let next: Version | undefined = !minor && !patch ? undefined : !last ? [0, 1, 0, 1]
    : minor ? (last[3] || last[2] ? [last[0], last[1] + 1, 0, 1] : [last[0], last[1], 0, 1]) : [last[0], last[1], last[2] + last[3], 1]
  if (pinned && (!last || compare(pinned, last) > 0) && (!next || compare(pinned, next) > 0)) next = pinned
  if (!next) return undefined
  const version = next.slice(0, 3).join('.')
  const notes = [...(breaking.length ? [['Breaking changes', breaking] as const] : []), ...SECTIONS.flatMap(item => sections.has(item.title) ? [[item.title, sections.get(item.title)!] as const] : [])]
    .map(([heading, lines]) => [`### ${heading}`, ...lines].join('\n')).join('\n\n')
  return { version, notes: notes || `Release ${version}` }
}

/** package.json 换版本号，别的一个字不动；没有 version 字段是 undefined。 */
export function bumpPackage(text: string, version: string): string | undefined {
  const current = (JSON.parse(text) as { version?: unknown }).version
  if (typeof current !== 'string') return undefined
  const bumped = text.replace(`"version": ${JSON.stringify(current)}`, `"version": ${JSON.stringify(version)}`)
  if ((JSON.parse(bumped) as { version?: unknown }).version !== version) throw new VersionError('package.json 的 version 换不上：不是 "version": "x.y.z" 这种写法，或者前面还有一个同样的 version')
  return bumped
}

/** package-lock.json 里记着的本项目版本号（最外层和 packages[""]）跟着换。排版不是 npm 写出来的那种就不动它，直接报错。 */
export function bumpLock(text: string, version: string): string {
  const lock = JSON.parse(text) as { version?: unknown; packages?: Record<string, { version?: unknown }> }
  if (JSON.stringify(lock, null, 2) + '\n' !== text) throw new VersionError('package-lock.json 的排版不是 npm 写出来的那种，没敢改')
  if (typeof lock.version === 'string') lock.version = version
  const root = lock.packages?.['']
  if (root && typeof root.version === 'string') root.version = version
  return JSON.stringify(lock, null, 2) + '\n'
}

export interface Cut {
  /** 版本号，不带 v。 */
  version: string
  /** 要发布的提交：切了版本提交就是它，没有就是合并提交（tag 打在上面）。 */
  commit: string
}

/**
 * 在 `directory`（已经检出 `merge`）里切版本并推上 `base`：不用切是 undefined，切好（或上一回已经切过）返回版本号和要发布的提交。
 * 上一个版本看 origin 上的 tag（`merge` 够得着的 vX.Y.Z 里最大的），不看本机：交付的检出是本机仓库的 worktree，本机的 tag 可能是上游的（fork 来的项目）或还没拉下来。
 * 一个都没有就算全部历史。版本号不比 package.json 写着的低（比如写着 1.0.0、没打过 tag 的），两样都没有才从 0.1.0 起。
 * origin 上有 v 开头的 tag、却没有一个是 vX.Y.Z 的：版本号归项目自己那套管（比如 v1.2.3-custom.1），不切。
 * 推送不带强制、分支和 tag 一起成或一起不成：`base` 上已经有别的提交、tag 已经在了都推不上去，抛 VersionError，这些提交留给下一次交付一起出版本。
 * `bump`：项目自己改版本号文件的那条命令（`delivery.version`），出错就抛；它改过的已跟踪文件一起进版本提交。
 */
export async function cutRelease(git: (args: string[]) => Promise<string>, directory: string, base: string, merge: string, bump?: (version: string) => Promise<void>): Promise<Cut | undefined> {
  const run = (...args: string[]) => git(['-C', directory, ...args])
  // 带注释的 tag 列两行：tag 本身和它指的提交（名字后面带 ^{}），要的是提交。
  const tags = new Map<string, string>()
  for (const line of (await run('ls-remote', '--tags', 'origin', 'refs/tags/v*')).split('\n')) {
    const [sha, ref] = line.trim().split('\t')
    if (!sha || !ref) continue
    const name = ref.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '')
    if (ref.endsWith('^{}') || !tags.has(name)) tags.set(name, sha)
  }
  const ours = [...tags.keys()].filter(name => TAG.test(name)).sort((a, b) => compare(versionOf(b)!, versionOf(a)!))
  if (tags.size && !ours.length) return undefined
  let previous: { version: string; commit: string } | undefined
  for (const name of ours) {
    if (await run('merge-base', '--is-ancestor', tags.get(name)!, merge).then(() => true, () => false)) { previous = { version: name.slice(1), commit: tags.get(name)! }; break }
  }
  // 上一回 tag 就打在这次合并上（没有 manifest 要改的）：切过了。
  if (previous?.commit === merge) return { version: previous.version, commit: merge }
  await run('fetch', '-q', 'origin', `refs/heads/${base}`)
  // base 上在这次合并之后的提交，新的在前。上一回切好推上去了、发布却没成的，接着用那个版本提交（不管这次算出来出不出版本：可能是切换前的旧交付按 CHANGELOG 切的）。
  const later = (await run('log', '--format=%H%x09%P%x09%s', `${merge}..FETCH_HEAD`)).split('\n').filter(Boolean).map(line => line.split('\t'))
  for (const [commit, parents, subject] of later) {
    const version = SUBJECT.exec(subject ?? '')?.[1]
    if (parents === merge && version) return { version, commit: commit! }
  }
  // 上一版以来合进来的提交都算，合并提交也算（merge 方式合并时它的标题是 PR 标题）；没有上一版就是全部历史。
  const log = await run('log', '--reverse', '-z', '--format=%B', previous ? `${previous.commit}..${merge}` : merge)
  // 版本号不比 package.json 写着的低：还没打过 tag 的、手动改高了的、写着预发布版本的，都从它往上升。
  const manifest = join(directory, 'package.json'), lock = join(directory, 'package-lock.json')
  const declared = existsSync(manifest) ? String((JSON.parse(readFileSync(manifest, 'utf8')) as { version?: unknown }).version) : undefined
  const start = [previous?.version, declared].flatMap(text => text && versionOf(text) ? [text] : []).sort((a, b) => compare(versionOf(a)!, versionOf(b)!)).at(-1)
  const plan = planRelease(start, log.split('\0').filter(text => text.trim()))
  if (!plan) return undefined
  const unsupported = UNSUPPORTED.find(name => existsSync(join(directory, name)))
  if (unsupported && !bump) throw new VersionError(`项目的版本号记在 ${unsupported} 里，project.yml 没写 delivery.version（改它的命令），没切`)
  if (later.length) throw new VersionError(`${base} 上已经有更新的提交，这次的改动留给下一次交付一起出版本`)
  const changed: string[] = []
  const bumped = existsSync(manifest) ? bumpPackage(readFileSync(manifest, 'utf8'), plan.version) : undefined
  if (bumped !== undefined) {
    writeFileSync(manifest, bumped); changed.push('package.json')
    if (existsSync(lock)) { writeFileSync(lock, bumpLock(readFileSync(lock, 'utf8'), plan.version)); changed.push('package-lock.json') }
  }
  if (bump) await bump(plan.version)
  let commit = merge
  // 不跑仓库自己的 git 钩子：这是机器做的版本提交，钩子里的检查（格式化、测试）在这里跑没有意义。
  if (bump ? (await run('status', '--porcelain', '--untracked-files=no')).trim() : changed.length) {
    await run('commit', '-q', '--no-verify', '-m', `chore: release ${plan.version}`, ...(bump ? ['-a'] : ['--', ...changed]))
    commit = (await run('rev-parse', 'HEAD')).trim()
  }
  // tag 建在本机仓库里（交付的检出是它的 worktree），推不上去就删掉，不留一个指错地方的 tag。说明里的 # 标题要留着（默认会当注释删掉）。
  // 不加 -f：本机已经有同名的 tag（从上游拉来的）就切不成，不覆盖它，推不上去时删的也只会是这里新建的。
  const tag = `v${plan.version}`
  await run('tag', '-a', '--cleanup=whitespace', '-m', plan.notes, tag, commit)
  try { await run('push', '-q', '--no-verify', '--atomic', 'origin', `${commit}:refs/heads/${base}`, `refs/tags/${tag}:refs/tags/${tag}`) }
  catch (error) {
    await run('tag', '-d', tag).catch(() => {})
    if (error instanceof Error && 'result' in error) throw error // 调度中止，不是推送失败
    throw new VersionError(`版本 ${plan.version} 推不上 ${base}：${String(error instanceof Error ? error.message : error).split('\n').filter(line => line.trim()).slice(-2).join(' ').slice(0, 300)}`)
  }
  return { version: plan.version, commit }
}
