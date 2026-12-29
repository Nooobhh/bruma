/**
 * 改动判断：一次改动走哪条路，按规则算，不靠人选也不靠 agent 自己判断。先看碰了哪里，再看改了多少：
 *   只动了文档（`isDoc`）      → docs（免检）：直接推，不测试、不审查、不发布
 *   碰了项目声明的关键路径    → full（完整流程）：PR、测试、审查、发布，不管改多少
 *   其余代码，改动小          → direct（直通）：测试通过后直接合入，不开 PR、不审查，要上线的照常发布
 *   其余代码，改动大          → full
 * 规则写在 `.bruma/project.yml` 的 `lanes` 里，读的是默认分支上的那份（改动不能给自己放宽规则）。
 * 改动一律从 git 读（`git diff --numstat --no-renames -z`）：`bruma ship` 合入前在你的仓库里算，执行方决定 PR 审不审时在它的检出里算，
 * 是同一份算法、同一种数据。直通合入的提交，执行方认 ship 记在上面的状态，不再从 GitHub 重算一遍：
 * 这套流程防的是忘（忘了走流程的提交没有这笔记录），不防作者故意伪造记录。
 */

/** 不走 PR、可以直接推默认分支的文档。和 mac/hooks/guard.mjs 的 FREE_DOCS 是同一份名单，改要一起改。 */
export const FREE_DOCS = ['README.md', 'README.zh-CN.md']
/** 文档：只改这些的走免检。CLAUDE.md、ROADMAP.md 只留本机（还没迁移的仓库照文档算），CHANGELOG.md 只有把它当产品内容的项目留着。和 mac/hooks/guard.mjs 的 DOCS 是同一份名单。 */
export const DOCS = [...FREE_DOCS, 'CLAUDE.md', 'ROADMAP.md', 'CHANGELOG.md']
/** 名单之外也算文档的：任何一层的 README，docs/ 下的 Markdown。docs/ 下别的文件（测试、schema）、别处的 .md（技能、运行时读的提示词）照代码算。 */
const DOC_PATTERNS = ['README*.md', 'docs/**/*.md']

/** 改规则本身（项目配置、审查要点）一定走完整流程。 */
const ALWAYS_CRITICAL = ['.bruma/**']
/** 认测试文件的默认写法；测试不计入行数和文件数（改动小不小只看被测的代码，免得为了过门槛少写测试）。 */
const DEFAULT_TESTS = ['test/**', 'tests/**', '**/__tests__/**', '*_test.go', '*.test.*', '*.spec.*', 'test_*.py', '*_test.py']
/** 小改动的默认门槛。 */
export const DEFAULT_SMALL = { lines: 30, files: 3 }

/** 走的哪条路记在合入的提交上（`bruma ship` 记的）：执行方靠它认出这是 ship 合入的，再拿规则重算一遍核对。 */
export const LANE_STATUS = 'bruma/lane'
/** 点名走完整流程（`bruma ship --full`）的 PR 贴这个标签：小改动的 PR 本来不审查，贴了就照常审。 */
export const FULL_LABEL = '完整流程'

export class LanesError extends Error {}

export interface LaneRules {
  /** 碰了就走完整流程的路径。 */
  critical: string[]
  /** 除完整流程外，独立 Worker 合并前还需人工确认。 */
  confirm: string[]
  /** DOCS 和 DOC_PATTERNS 之外也算文档的路径。 */
  docs: string[]
  /** 测试文件。 */
  tests: string[]
  /** 小改动的门槛（不算文档和测试）；lines 为 0 表示这个项目不允许直通。 */
  small: { lines: number; files: number }
}
/** 一个文件改了多少；`binary` 的行数算不出来。重命名在这里是两条：删掉旧路径、加上新路径，所以两头的路径都会过关键路径那一关。 */
export interface Change { path: string; added: number; deleted: number; binary?: boolean }
export interface Lane {
  lane: 'docs' | 'direct' | 'full'
  /** 给人看的一句话：为什么走这条路。 */
  reason: string
  /** 计入门槛的文件数和行数（不算文档和测试）。 */
  files: number
  lines: number
}
export const LANE_NAME = { docs: '免检', direct: '直通', full: '完整流程' } as const

/** 读 project.yml 的 `lanes`；没写就是默认规则。 */
export function parseLanes(raw: unknown, where = '.bruma/project.yml'): LaneRules {
  if (raw === undefined || raw === null) return { critical: [], confirm: [], docs: [], tests: DEFAULT_TESTS, small: { ...DEFAULT_SMALL } }
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new LanesError(`${where} 的 lanes 要是键值对`)
  const { critical, confirm, docs, tests, small, ...extra } = raw as Record<string, unknown>
  if (Object.keys(extra).length) throw new LanesError(`${where} 的 lanes 里不认识 ${Object.keys(extra).join('、')}；能写的有 critical、confirm、docs、tests、small`)
  const list = (value: unknown, name: string): string[] | undefined => {
    if (value === undefined) return undefined
    const items = Array.isArray(value) ? value : [value]
    if (items.some(item => typeof item !== 'string' || !item.trim())) throw new LanesError(`${where} 的 lanes.${name} 要写路径（可以带 * 和 **）的列表`)
    return (items as string[]).map(item => item.trim())
  }
  const size = { ...DEFAULT_SMALL }
  if (small !== undefined) {
    if (typeof small !== 'object' || small === null || Array.isArray(small)) throw new LanesError(`${where} 的 lanes.small 要写成 { lines: 行数, files: 文件数 }`)
    const { lines, files, ...more } = small as Record<string, unknown>
    if (Object.keys(more).length) throw new LanesError(`${where} 的 lanes.small 里不认识 ${Object.keys(more).join('、')}`)
    for (const [name, value] of [['lines', lines], ['files', files]] as const) {
      if (value === undefined) continue
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new LanesError(`${where} 的 lanes.small.${name} 要写不小于 0 的整数`)
      size[name] = value
    }
  }
  return { critical: list(critical, 'critical') ?? [], confirm: list(confirm, 'confirm') ?? [], docs: list(docs, 'docs') ?? [], tests: list(tests, 'tests') ?? DEFAULT_TESTS, small: size }
}

/**
 * 路径对不对得上一条写法。带 `/` 的从仓库根对起，不带的对文件名（任何一层目录下的都算）；
 * `*` 不跨目录，`**` 跨；写的是目录（`src/core`、`src/core/`）就算它下面的全部。
 */
export function matches(pattern: string, path: string): boolean {
  const plain = pattern.replace(/^\.\//, '').replace(/\/+$/, '')
  if (!plain) return false
  const anchored = plain.includes('/')
  const body = plain.split(/(\*\*\/|\*\*|\*|\?)/).map(part =>
    part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('')
  // s 标志：路径里可以有换行（文件名里真带换行的），不加的话 .* 对不上它，关键路径就漏了。
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${body}(?:/.*)?$`, 's').test(path)
}
const hits = (patterns: string[], path: string) => patterns.some(pattern => matches(pattern, path))
/** 算不算文档。只改文档的不检查、不审查、不发布；混着代码的 PR，审查也只看代码那部分。 */
export const isDoc = (rules: LaneRules, path: string): boolean => DOCS.includes(path) || hits([...DOC_PATTERNS, ...rules.docs], path)

/** 改了多少代码：不算文档（`isDoc`）和测试（`lanes.tests`）；二进制算不出行数，按 0 行。 */
export function codeSize(rules: LaneRules, changes: Change[]): { files: number; lines: number; counted: Change[] } {
  const counted = changes.filter(change => !isDoc(rules, change.path) && !hits(rules.tests, change.path))
  return { files: counted.length, lines: counted.reduce((sum, change) => sum + change.added + change.deleted, 0), counted }
}

/** 这次改动走哪条路。 */
export function laneOf(rules: LaneRules, changes: Change[]): Lane {
  const full = (reason: string, files = 0, lines = 0): Lane => ({ lane: 'full', reason, files, lines })
  if (!changes.length) return full('没有改动')
  const some = (paths: string[]) => `${paths.slice(0, 3).join('、')}${paths.length > 3 ? ` 等 ${paths.length} 个` : ''}`
  const critical = changes.filter(change => hits([...ALWAYS_CRITICAL, ...rules.critical, ...rules.confirm], change.path)).map(change => change.path)
  if (critical.length) return full(`碰了关键路径：${some(critical)}`)
  if (changes.every(change => isDoc(rules, change.path))) return { lane: 'docs', reason: `只改了文档：${some(changes.map(change => change.path))}`, files: 0, lines: 0 }
  const { files, lines, counted } = codeSize(rules, changes)
  const binary = counted.filter(change => change.binary).map(change => change.path)
  if (binary.length) return full(`有二进制文件，改了多少算不出来：${some(binary)}`, files, lines)
  if (rules.small.lines <= 0 || rules.small.files <= 0) return full('这个项目不允许直通', files, lines)
  if (files > rules.small.files || lines > rules.small.lines) {
    return full(`改动不小：${files} 个文件 ${lines} 行（门槛 ${rules.small.files} 个文件 ${rules.small.lines} 行，不算文档和测试）`, files, lines)
  }
  return { lane: 'direct', reason: files ? `小改动：${files} 个文件 ${lines} 行，没碰关键路径` : '只改了测试和文档', files, lines }
}

/**
 * `git diff --numstat --no-renames -z` 的输出：每条 `增\t删\t路径`，以 NUL 结尾，二进制是 `-\t-\t路径`。
 * 一定要带 -z：不带的话中文、带空白的路径会被加引号转义，和规则里写的路径对不上。
 * 带 --no-renames：重命名算成删旧的、加新的两条，两头的路径都在。
 */
export function parseNumstat(text: string): Change[] {
  return text.split('\0').filter(Boolean).map(record => {
    const first = record.indexOf('\t'), second = record.indexOf('\t', first + 1)
    const added = record.slice(0, first), deleted = record.slice(first + 1, second), path = record.slice(second + 1)
    return added === '-' ? { path, added: 0, deleted: 0, binary: true } : { path, added: Number(added), deleted: Number(deleted) }
  })
}
/** ship 记在提交上的那句话（`免检：…`、`直通：…`）说的是哪条路；认不出来就是 undefined。 */
export function laneFromStatus(description: string | undefined): Lane['lane'] | undefined {
  return (Object.keys(LANE_NAME) as Lane['lane'][]).find(lane => description?.startsWith(`${LANE_NAME[lane]}：`))
}

/**
 * 审查只看代码：PR 的 diff 按 `diff --git a/旧 b/新` 分段，两头都是文档的那段去掉。
 * 认不出路径的段（带引号的中文路径等）留着照审。
 */
export function codeDiff(diff: string, doc: (path: string) => boolean): string {
  return diff.split(/^(?=diff --git )/m).filter(part => {
    const paths = /^diff --git a\/(.+) b\/(.+)\n/.exec(part)
    return !paths || !doc(paths[1]!) || !doc(paths[2]!)
  }).join('')
}
