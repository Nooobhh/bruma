/** 测试用的假 GitHub：只认交付会用到的那几个 gh 命令，状态都在内存里。 */
import type { Codex, CodexJob, CodexResult } from '../../mac/executor/codex.ts'

export const DELIVERY_YML = `review: .bruma/review.md
check: test
publish: ./scripts/deploy.sh
health: ssh hub-host curl -fsS http://127.0.0.1:4600/health
wait: 10
`

/** 改动的文件名（交付只看名字：是不是只改了文档）。 */
export type FakeFile = string
const fileOf = (filename: FakeFile) => ({ filename })

export function fakeGitHub(repo = 'owner/app', number = 7) {
  const state = {
    pr: { number, state: 'open', draft: false, merged: false, title: '加个 /ping', html_url: `https://github.com/${repo}/pull/${number}`,
      head: { sha: 'head1', ref: 'feature/ping', repo: { full_name: repo } as { full_name: string } | null }, base: { ref: 'main' }, merge_commit_sha: null as string | null, merged_at: null as string | null, body: '加了 /ping',
      labels: [] as { name: string }[],
      /** PR 改了哪些文件；只写名字的不带行数（和以前一样，算不出改了多少），要带行数就写全。 */
      files: ['app.js'] as FakeFile[] },
    /** 每个提交上的状态，新的在前。 */
    statuses: new Map<string, { context: string; state: string; description: string; created_at?: string }[]>(),
    /** PR 上的评论正文。 */
    comments: [] as string[],
    /** main 上的文件。 */
    files: new Map<string, string>([['.bruma/delivery.yml', DELIVERY_YML], ['.bruma/review.md', '## 审查要点\n\n- 别把密钥写进代码']]),
    /** main 上的提交，旧的在前；比较版本时用。 */
    main: ['base0'],
    /** 合并失败时的报错。 */
    mergeFails: undefined as string | undefined,
    /** 别处合进 main 的 PR（不是 state.pr），查绕过交付时列出来。 */
    closed: [] as { number: number; title: string; html_url: string; merged_at: string | null; closed_at?: string; merge_commit_sha?: string; head: { sha: string } }[],
    /** 最近进 main 的提交；`pr` 是它属于哪个 PR，没有就是直接推上去的。 */
    pushed: [] as { sha: string; message: string; author: string; pr?: number; date?: string; files?: FakeFile[] }[],
    /** main 上改过交付配置的提交的时间，新的在前；最后一个是接入交付的那一下。 */
    configured: ['2026-01-01T00:00:00Z'],
    /** 接入交付的那个提交（configured 里最早的那个）的提交号；不写就不带。 */
    onboarded: undefined as string | undefined,
    /** 被删掉的分支。 */
    deleted: [] as string[],
    refs: new Map<string, string>(),
    /** 仓库里建过的标签。 */
    labels: [] as string[],
    /** 认不认“一次看所有项目”的那个查询（GraphQL）。默认不认：执行方问不出来就每轮全都细查，和没有这一步时一样。 */
    glance: false,
  }
  const calls: string[][] = []
  const prefix = `repos/${repo}/`
  const gh = async (args: string[]): Promise<string> => {
    calls.push(args)
    if (args[0] === 'pr' && args[1] === 'merge') {
      if (state.mergeFails) throw new Error(state.mergeFails)
      const head = args[args.indexOf('--match-head-commit') + 1]
      if (head !== state.pr.head.sha) throw new Error('head 对不上')
      Object.assign(state.pr, { state: 'closed', merged: true, merge_commit_sha: `merge-of-${head}`, merged_at: new Date().toISOString() })
      state.pushed.push({ sha: `merge-of-${head}`, message: state.pr.title, author: 'bruma', pr: number })
      state.main.push(`merge-of-${head}`)
      return ''
    }
    if (args[0] === 'pr' && args[1] === 'ready') {
      if (args[2] !== String(number) || args[args.indexOf('--repo') + 1] !== repo) throw new Error(`假 GitHub 没有这个 PR：gh ${args.join(' ')}`)
      state.pr.draft = args.includes('--undo')
      return ''
    }
    if (args[0] === 'api' && args[1] === 'graphql' && state.glance) {
      // 查询里问了几个仓库就回几个，都是这一个仓库现在的样子：默认分支的头提交、开着的 PR。
      const asked = args.join(' ').match(/r\d+: repository/g) ?? []
      const now = { defaultBranchRef: { target: { oid: state.pushed.at(-1)?.sha ?? state.main.at(-1)! } },
        pullRequests: { nodes: state.pr.state === 'open' ? [{ number, isDraft: state.pr.draft, isCrossRepository: state.pr.head.repo?.full_name.toLowerCase() !== repo.toLowerCase(),
          headRefOid: state.pr.head.sha, labels: { nodes: state.pr.labels } }] : [] } }
      return JSON.stringify({ data: Object.fromEntries(asked.map((_, index) => [`r${index}`, now])) })
    }
    const target = args.find(arg => arg.startsWith(prefix))
    if (args[0] !== 'api' || !target) throw new Error(`假 GitHub 不认识：gh ${args.join(' ')}`)
    const path = target.slice(prefix.length)
    const post = args.includes('-X')
    const field = (name: string) => args.filter((_, index) => args[index - 1] === '-f').find(item => item.startsWith(`${name}=`))?.slice(name.length + 1)
    if (path === 'pulls?state=open&per_page=50') return JSON.stringify(state.pr.state === 'open' ? [state.pr] : [])
    if (path.startsWith(`pulls/${number}/files`)) {
      const files = state.pr.files.map(file => typeof file === 'string' ? fileOf(file) : file) as { filename: string; previous_filename?: string }[]
      if (args.includes('--jq')) return files.flatMap(file => [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]).join('\n')
      return JSON.stringify(files)
    }
    if (path.startsWith(`pulls/${number}/commits`)) {
      const commits = [...(state.statuses.has('old') ? [{ sha: 'old' }] : []), { sha: state.pr.head.sha }]
      if (args.includes('--jq')) return commits.map(commit => commit.sha).join('\n')
      return JSON.stringify(commits)
    }
    if (/^pulls\/\d+\/files/.test(path)) return JSON.stringify([{ filename: 'app.js' }])
    if (path === `pulls/${number}`) return args.includes('Accept: application/vnd.github.diff') ? state.pr.files.map(file => `diff --git a/${file} b/${file}\n+// ${state.pr.head.sha}\n`).join('') : JSON.stringify(state.pr)
    // 别处合进 main 的 PR 也能按编号查到（接着发布已合并的 PR 时要读它）。
    const other = /^pulls\/(\d+)$/.exec(path)
    const closed = other && state.closed.find(item => item.number === Number(other[1]))
    if (closed) return JSON.stringify({ ...closed, state: 'closed', merged: !!closed.merged_at, base: { ref: 'main' }, head: { ref: `pr-${closed.number}`, repo: { full_name: repo }, ...closed.head } })
    const file = /^contents\/(.+)\?ref=(.+)$/.exec(path)
    if (file) {
      const found = state.files.get(file[1]!)
      if (found === undefined) throw new Error('gh: Not Found (HTTP 404)')
      return found
    }
    const statuses = /^commits\/(.*)\/statuses/.exec(path)
    if (statuses) {
      const output = state.statuses.get(statuses[1]!) ?? []
      if (args.includes('--jq')) return output.map(item => `${item.context}\t${item.state}`).join('\n')
      return JSON.stringify(output)
    }
    const status = /^statuses\/(.+)$/.exec(path)
    if (status && post) {
      state.statuses.set(status[1]!, [{ context: field('context')!, state: field('state')!, description: field('description')!, created_at: new Date().toISOString() }, ...state.statuses.get(status[1]!) ?? []])
      return '{}'
    }
    if (path.startsWith('statuses/')) return '{}'
    if (path === 'labels' && post) {
      if (state.labels.includes(field('name')!)) throw new Error('gh: Validation Failed (HTTP 422)')
      state.labels.push(field('name')!)
      return '{}'
    }
    if (path === `issues/${number}/labels` && post) {
      const name = field('labels[]')!
      if (!state.labels.includes(name)) throw new Error(`gh: 标签 ${name} 还没建 (HTTP 422)`)
      if (!state.pr.labels.some(label => label.name === name)) state.pr.labels.push({ name })
      return '[]'
    }
    const unlabel = new RegExp(`^issues/${number}/labels/(.+)$`).exec(path)
    if (unlabel && args.includes('DELETE')) {
      state.pr.labels = state.pr.labels.filter(label => label.name !== decodeURIComponent(unlabel[1]!))
      return '[]'
    }
    if (path.startsWith(`issues/${number}/comments`)) {
      if (post) { state.comments.push(field('body')!); return '{}' }
      // 照 --jq 的写法：带 jq 里写的那个标记的评论，每条一行 JSON 字符串。
      const marker = /startswith\("([^"]+)"\)/.exec(args.join(' '))?.[1] ?? '<!-- bruma:review -->'
      return state.comments.filter(body => body.startsWith(marker)).map(body => JSON.stringify(body)).join('\n')
    }
    if (path.startsWith('pulls?state=closed&')) return JSON.stringify([...state.pr.merged ? [state.pr] : [], ...state.closed])
    if (path.startsWith('commits?sha=main&path=')) return JSON.stringify(state.configured.map((date, index) => ({ ...(index === state.configured.length - 1 && state.onboarded ? { sha: state.onboarded } : {}), commit: { committer: { date } } })))
    const ref = /^git\/refs\/heads\/(.+)$/.exec(path)
    if (ref && post) { state.deleted.push(ref[1]!); return '' }
    const customRef = /^git\/refs\/(.+)$/.exec(path)
    if (customRef && args.includes('DELETE')) { state.refs.delete('refs/' + customRef[1]!); return '' }
    // 只有一页：翻到第二页就没有了。
    if (path.startsWith('commits?sha=main&') && /[?&]page=(?!1(&|$))\d+/.test(path)) return '[]'
    if (path.startsWith('commits?sha=main&')) return JSON.stringify([...state.pushed].reverse().map(item => ({ sha: item.sha, html_url: `https://github.com/${repo}/commit/${item.sha}`, commit: { message: item.message, author: { name: item.author }, committer: { date: item.date } } })))
    const commit = /^commits\/([^/?]+)$/.exec(path)
    if (commit) {
      // 按分支名问就是它最新的那个提交。
      const sha = commit[1] === 'main' ? state.pushed.at(-1)?.sha ?? state.main.at(-1)! : commit[1]!
      const pushed = state.pushed.find(item => item.sha === sha)
      return JSON.stringify({ sha, html_url: `https://github.com/${repo}/commit/${sha}`, commit: { message: pushed?.message ?? sha, committer: { date: pushed?.date ?? new Date().toISOString() } },
        files: (pushed?.files ?? ['app.js']).map(fileOf) })
    }
    const owners = /^commits\/(.+)\/pulls$/.exec(path)
    if (owners) return JSON.stringify(state.pushed.filter(item => item.sha === owners[1] && item.pr !== undefined).map(item => ({ number: item.pr })))
    const compare = /^compare\/(.+)\.\.\.(.+)$/.exec(path)
    if (compare) {
      const [from, to] = [state.main.indexOf(compare[1]!), state.main.indexOf(compare[2]!)]
      if (from === -1 || to === -1) throw new Error('gh: No common ancestor (HTTP 404)')
      return to === from ? 'identical' : to > from ? 'ahead' : 'behind'
    }
    throw new Error(`假 GitHub 没有 ${path}`)
  }
  return { state, gh, calls }
}

/**
 * 假的 codex。审查（带 review 的）按 `reviews` 里排好的回复当场结束；开发的那种一直跑着，由测试调 `finish` 结束。
 */
export function fakeCodex() {
  const jobs: CodexJob[] = []
  const live: { job: CodexJob; session: string; finish: (result: CodexResult) => void; stopped: boolean }[] = []
  const reviews: string[] = []
  let next = 1
  const codex: Codex = job => {
    jobs.push(job)
    let finish!: (result: CodexResult) => void
    const done = new Promise<CodexResult>(resolve => { finish = resolve })
    if (job.review) {
      finish({ code: 0, last: reviews.shift() ?? '{"findings":[]}', tail: '' })
      return { session: Promise.resolve('review'), done, stop: () => {} }
    }
    const session = job.resume ?? `thread-${next++}`
    const entry = { job, session, finish, stopped: false }
    live.push(entry)
    return { session: Promise.resolve(session), done, stop: () => { entry.stopped = true; finish({ code: null, last: '', tail: '已结束' }) } }
  }
  /** 结束最近一个还在跑的开发会话。 */
  const finish = async (result: Partial<CodexResult> = {}) => {
    const entry = live.filter(item => !item.stopped).at(-1)!
    entry.stopped = true
    entry.finish({ code: 0, last: '', tail: '', ...result })
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  return { codex, jobs, live, reviews, finish }
}

const INFO_LINE = (n: number) => `{"level":"INFO","time":"2026-11-20T04:02:46.374Z","caller":"service/cache_service.go:350","msg":"[CacheWarm] refresh - input: ${n} bytes, done","service":"app","env":"production","component":"service.cache","legacy_printf":true}`
/**
 * 模拟一次 Go 项目 `boxci run test` 的输出：被测程序打满 INFO 日志，真正的失败（Go 的 `--- FAIL`）夹在中间。
 * `log` 是 boxci 记下的完整日志；`screen` 是它屏幕上的输出：日志最后 40 行（全是 INFO）加结果和日志路径。
 */
export function noisyBoxciRun(logFile: string): { log: string; screen: string } {
  const noise = (from: number, count: number) => Array.from({ length: count }, (_, index) => INFO_LINE(from + index))
  const log = [
    '::boxci:: start test 1',
    ...noise(0, 3000),
    '2026/11/20 03:59:46 ERROR cache refresh: upstream rejected key=k2 error="error: code=400"',
    '--- FAIL: TestOrderTotalsRoundDown (0.01s)',
    '    order_total_test.go:85: ',
    INFO_LINE(-1),
    '        \tError Trace:\t/data/home/ci/app/src/backend/internal/service/order_total_test.go:85',
    '        \tError:      \t"31" is not less than "16"',
    '        \tTest:       \tTestOrderTotalsRoundDown',
    ...noise(3000, 2000),
    'FAIL',
    'FAIL\texample.com/app/internal/service\t220.329s',
    'ok  \texample.com/app/migrations\t0.006s',
    ...noise(5000, 60),
    'FAIL',
    '::boxci:: end test 1 1 382',
  ].join('\n') + '\n'
  const screen = ['上传 app cb688c3e1', '▶ test 1/1: cd backend && go test -tags=unit ./...', '  失败（退出码 1），382 秒',
    '', '—— 日志最后 40 行 ——', ...noise(5020, 40), '', 'app cb688c3e1（v1.4.0）在 4c8g 上：未通过', '  test 1: 失败（退出码 1）382 秒', `  日志 ${logFile}`].join('\n')
  return { log, screen }
}
