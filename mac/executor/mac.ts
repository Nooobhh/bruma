/**
 * Mac 上的执行方，由菜单栏应用 Bruma.app 起的进程（bin/executor.mjs）跑着：挂着中台的广播，有活就领，开 worktree。要持续对话的活用 herdr-core 的 `hc` 开 herdr 会话（不经 Alma），
 * 无头的活直接起 `codex exec`。进度和结果由 agent 自己用 `bruma report` 回报；这里只盯着停了却没回报的，替它报一声。
 * agent 提了 PR、报了就绪之后，由这里走交付：审查、检查、合并、发布、核对（见 delivery.ts），不过就把意见发回原会话。
 * 说话的地方：中台的本机接口（领活、开工、收输入、回报）、本机的 hc（herdr 会话）、codex、gh、git、boxci，以及 Alma 的本机接口（只用来核对它看不看得到会话）。
 * 中台派的会话由这里跟：不让 Alma 再跟一遍（会话带 `bruma.ticket` 标签，执行点拦截据此拦 `alma herdr follow`）。
 * 中台和 Alma 不在同一台机器时，这里还兼任通知的发送方：从中台取待决定和结果，让本机的 Alma 在主对话里说出来。
 */
import { execFile, spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { codexRunner, type Codex, type CodexResult, type CodexRun } from './codex.ts'
import { RETURN_LABEL, TICKET_LABEL, hcHerdr, type Herdr, type Pane } from './herdr.ts'
import { systemProxy } from './proxy.ts'
import { LSOF, parseProcs, sweep, toTrash } from './cleanup.ts'
import { Delivery, MAX_PUBLISHES, MAX_ROUNDS, bypasses, ownBranch, returnedLabel, type Delivered, type Reviewer, type Shell } from './delivery.ts'
import { resume } from './resume.ts'
import { PROJECT_FILE } from './project.ts'
import { discover } from './discover.ts'
import type { Critic } from './critic.ts'
import type { Judge } from './judge.ts'
import { almaArchive, type Archived } from './lead.ts'
import { almaSleep, waking, type Sleep } from './sleep.ts'
import { almaAlive, almaProbes, almaWatch, auditRequest, installedAlma } from './alma-watch.ts'
import { Dispatch, type Outcome } from './dispatch.ts'
import { linkLocalDocs } from './local-docs.ts'
import { leadThreads } from '../hooks/guard.mjs'
import { parseSettings } from '../hooks/settings.mjs'
import { dropReturn, handoffDir, handoffText, listReturns, loadReturn, markTold, pusher, saveReturn, type ReturnRecord, type ShipmentRecord } from '../hooks/handoff.mjs'
import { repoName, tag, type PrState, type Tone } from '../../shared/notice.ts'
import type { Approval, ApprovalReason, ApprovalRequest } from '../../shared/approval.ts'

export const DEFAULT_HUB = 'http://127.0.0.1:4517'
/** 项目有了变化（推了提交、开了 PR）之后接着细查多久：比“刚推上来的提交先不定性”的那段时间长一点。 */
const WATCH_AFTER_CHANGE_MS = 15 * 60_000
/** 发布没成之后接着细查多久：够把三次重试（隔 10 分钟一次）走完。 */
const WATCH_AFTER_BROKEN_MS = 45 * 60_000
/** 没动静的项目多久细查一遍兜底。 */
const FULL_SCAN_MS = 60 * 60_000
/** 同一个 PR 的交付接连出错这么久，再告诉你一声它卡住了。 */
const STALLED_MS = 60 * 60_000
/** 多久把各项目本机上已合并的分支和 worktree 清一遍。 */
const SWEEP_MS = 60 * 60_000
/** 查绕过交付往回看多久：Mac 合盖两天回来也补得上。 */
const AUDIT_WINDOW_MS = 48 * 3600_000
/** 合并后发布没成（失败、超时），隔这么久自动再发一次；最多 MAX_PUBLISHES 次。 */
const REPUBLISH_MS = 10 * 60_000
/** 扫项目时每个仓库最多这么久拉一次 main。 */
const FETCH_MAIN_MS = 10 * 60_000
/** 打回交给还在跑的 Claude Code 会话后，这么久还没交出去（它没在等打回），就经 Alma 提醒你跟它说一句。 */
const NUDGE_MS = 10 * 60_000
/** 打回这么久头提交还没变，就经 Alma 提醒你；之后每天一次。 */
const REMIND_MS = 3 * 3600_000
const STOPPED = ['idle', 'done', 'blocked']
const FINISHED = ['ready', 'failed', 'dropped']
/** 停着是应该的：做完了、交付中。 */
const SETTLED = [...FINISHED, 'waiting']
/** 中台派的活开 herdr 会话最多开几次（第一次加重开的两次）。 */
const MAX_OPENS = 3
/** 无头会话的编号前面加这个，和 herdr 的会话分开。 */
const CODEX = 'codex:'
/**
 * launchd 起的 Bruma.app 和执行方 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin；codex、gh、boxci、node 装在这几处。codex 自己和它跑的命令
 * （bruma report、gh、git push）也用这个 PATH。
 */
export const PATH = [join(homedir(), '.local/bin'), join(homedir(), '.local/share/npm/bin'), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? '/usr/bin:/bin'].join(':')
/** agent 进新目录时问信不信任的那一屏（Claude Code、Codex）。 */
const TRUST = /trust (this|the) (folder|files|contents|directory)|trust the contents/i
/** 会话停在“是否信任这个目录”上，而目录是你自己的：不替你选，也不能往里发字（末尾的回车会把默认的“不信任，退出”选上）。 */
class TrustNeeded extends Error {
  pane: string
  constructor(pane: string) { super(`会话 ${pane} 停在信任确认上，等你选信任`); this.pane = pane }
}
/** 本机的 claude 命令没登录：herdr 里起的 Claude Code 用的是它自己的登录（桌面端的用不上），一开口就报 Login expired，发进去的意见等于没交。 */
class LoginNeeded extends Error {
  constructor() { super('本机的 claude 命令没登录') }
}

export interface ExecutorOptions {
  /** 中台地址。 */
  hub?: string
  /** Alma 本机接口地址。 */
  alma?: string
  worker: string
  host: string
  /** 跑的是哪个提交（发布时写进 VERSION）；连中台时报上去，交付核对线上版本用。开发目录里没有就不报。 */
  version?: string
  /** 每张单一个目录：有项目的是该项目的 worktree，没项目的是空目录。 */
  workRoot: string
  /** 扫这个目录下的项目报给中台（平时是 ~/Project）；不给就不扫，项目只看 hub.yml 里写的。 */
  projectsRoot?: string
  /** 你的 GitHub 账号、项目根下不算开发项目的目录：和 hook 同一份设置（executor.json，见 mac/hooks/settings.mjs）。 */
  owners?: string[]
  exclude?: string[]
  evaluationBox?: string
  confirmPaths?: string[]
  evaluate?: { env: string; model: string; reasoning?: boolean }[]
  log?: (line: string) => void
  /** 多久看一次会话有没有停下没回报。 */
  checkMs?: number
  /** 多久查一次 GitHub 上开着的 PR。 */
  scanMs?: number
  /** 广播断了多久后重连。 */
  retryMs?: number
  /** 开会话后最多等多久 agent 就绪。 */
  readyMs?: number
  pause?: (ms: number) => Promise<void>
  send?: typeof fetch
  /** 跑 git、gh 这类命令，返回标准输出。 */
  run?: (command: string, args: string[]) => Promise<string>
  /** 跑一条 shell 命令（检查、发布、读线上版本），拿回退出码和输出。 */
  shell?: (command: string, options: { cwd: string; env?: Record<string, string>; timeoutMs: number; logFile?: string }) => Promise<Shell>
  codex?: Codex
  /** 交付审查意见的批评（经模型网关）；不给就不批评。bin/executor.mjs 按 ~/.config/bruma/jev.env 建。 */
  critic?: Critic
  judge?: Judge
  /** herdr 会话；测试时换成假的。 */
  herdr?: Herdr
  /** Alma 的会话休眠（睡着的发话前先叫醒）；不给就用 Alma 本机接口。 */
  sleep?: Sleep
  /** Alma 的统筹登记文件（leads.json）；测试时换成临时的。 */
  leads?: string
  /** 归档统筹子会话在 Alma 侧栏的对话；测试时换成假的。不给就用 Alma 本机接口。 */
  archive?: (pane: string) => Promise<Archived>
  /** 装着的 Alma 是哪个版本；测试时换成假的。不给就读 Alma.app 的 Info.plist。 */
  almaVersion?: () => Promise<string>
  /** 记下查过哪个版本的 Alma 的文件；测试时换成临时的。 */
  almaState?: string
  /** 工单结束多久后收掉它的会话。 */
  lingerMs?: number
  /** 打回交接的本机目录（谁推的分支、打回意见交给谁）；测试时换成临时目录。 */
  handoffDir?: string
  now?: () => number
  /** 手上正在做的事。bin/executor.mjs 传 `sharedInFlight()`，换代码前后的执行方共用；不给就自己一份。 */
  inFlight?: InFlight
  /** 应用已持久化的 evaluator dispute 决定。invalid/counterexample/uphold 必须由 evaluator delivery 实现。 */
  applyApproval?: (approval: Approval) => Promise<void>
}
/**
 * 执行方手上正在做的事。发布时 bin/executor.mjs 在进程里换代码，只等旧执行方停下 5 秒就启动新的，旧执行方手上的交付、无头会话会接着跑完；
 * 新旧执行方共用这一份，新的才看得见旧的在做什么：不重复交付、不在同一个检出目录里抢，不把还在跑的无头会话当成不在了。
 */
export interface InFlight {
  /** 正在跑的无头会话，按工单。 */
  runs: Map<string, CodexRun>
  /** 无头会话正跑着时到的消息，等这一轮结束再接着交给它。 */
  held: Map<string, string[]>
  /** 正在交付的 PR（仓库#编号）、直接合入的提交（仓库@提交号）和工单。 */
  delivering: Set<string>
  /** 同一个仓库一次只交付一个：交付的检出目录只有一份。 */
  lanes: Map<string, Promise<void>>
}
const IN_FLIGHT = Symbol.for('bruma.executor.inFlight')
/** 这个进程里执行方共用的那一份。每次换代码加载的是新复制的代码，模块里的变量不共用，所以挂在 globalThis 上；旧版留下的缺哪项补哪项。 */
export function sharedInFlight(): InFlight {
  const shared = (globalThis as Record<symbol, Partial<InFlight>>)[IN_FLIGHT] ??= {}
  shared.runs ??= new Map(); shared.held ??= new Map(); shared.delivering ??= new Set(); shared.lanes ??= new Map()
  return shared as InFlight
}
type Announcement = { type: 'job' } | { type: 'inputs'; ticketId: string } | { type: 'stop'; ticketId: string; assignmentId?: string; reason: string }
  | { type: 'deliver'; ticketId: string } | { type: 'notify' }
interface PullRequest { repo: string; number: number; url: string; title?: string; /** PR 的分支。 */ branch?: string
  /** 项目名，通知第一行标它；没有用仓库名。 */
  project?: string
  /** PR 说明：飞书上开主卡时发进话题，当“这次合并的内容”。 */
  summary?: string }
/** 从 GitHub 接口拿到的一个 PR 里取出要用的几项。 */
const pullOf = (project: Pick<Project, 'repo' | 'name'>, pull: any): PullRequest => ({ repo: project.repo, number: pull.number, url: pull.html_url, title: pull.title,
  branch: pull.head?.ref, project: project.name, ...(pull.body ? { summary: pull.body } : {}) })
/** PR 类通知第一行开头的标记：项目名和 PR 编号。 */
const prTag = (pr: Pick<PullRequest, 'repo' | 'number' | 'project'>) => tag(pr.project ?? repoName(pr.repo), pr.number)
/** 飞书上 PR 主卡要的：项目、标题、链接、分支、PR 说明，加上现在到哪一步了。 */
const prState = (pr: PullRequest, status: string): PrState => ({ project: pr.project ?? repoName(pr.repo), title: pr.title ?? `${pr.repo}#${pr.number}`, url: pr.url, status,
  ...(pr.branch ? { branch: pr.branch } : {}), ...(pr.summary ? { summary: pr.summary } : {}) })
/** 上线通知里说版本号的那半句：这次出了哪个版本；有要出版本的提交却没切成的说原因。 */
const versionNote = (result: { release?: string; unversioned?: string }) =>
  result.release ? `，版本号 ${result.release}` : result.unversioned ? '（版本号没切成）' : ''
/** 发布命令说还有一步要人做（退出码 MANUAL_EXIT）：上线通知的标题和正文都要说出来。 */
const todoNote = (result: { todo?: string }) => result.todo ? `；还有一步要你做：${result.todo}` : ''
const liveHead = (result: { todo?: string }) => result.todo ? '已上线，还有一步要你做' : '已上线'
/** 这台机器上登记了 GitHub 仓库的项目；`reviewer` 是没有工单时用的审查器。 */
interface Project { name: string; repo: string; path: string; reviewer: Reviewer; delivery?: boolean }
/** 一次交付：有工单的带上工单；`local` 是本机这个仓库的一个检出。 */
interface Target { ticket?: any; pr: PullRequest; reviewer: Reviewer; local: string }
/** 交给 agent 的一张单需要知道的。 */
interface Work { ticketId: string; title: string; scope: string; agent: string; directory: string; branch?: string | undefined
  /** 项目目录：会话归到它的工作区。没有项目的活就是工作目录自己。 */
  folder: string
  /** 项目的 GitHub 仓库；用于开发时开 PR。 */
  repo?: string | undefined
  /** 无头：中途没人回答。 */
  headless?: boolean | undefined
  /** 工单的项目，通知第一行标它。 */
  project?: string | undefined
  /** 是否为项目启用了自动交付。 */
  delivery?: boolean }

/** 执行方起的命令（git、gh、codex、boxci、发布脚本）看到的环境：补上 PATH，系统代理开着就带上代理变量（每次现读，跟着你的开关走）。 */
export const childEnv = (): NodeJS.ProcessEnv => ({ ...process.env, ...systemProxy(), PATH })
export const runCommand = (command: string, args: string[]): Promise<string> => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: 120_000, maxBuffer: 64 * 1024 * 1024, env: childEnv() }, (error, stdout, stderr) => {
    if (error) reject(new Error(`${command} ${args.join(' ')} 失败：${(stderr || error.message).trim().slice(0, 300)}`))
    else resolve(stdout)
  })
})
/** 命令输出在内存里最多留这么多字（最后一段）；要完整的传 `logFile`。 */
export const OUTPUT_CHARS = 200_000
export const runShell = (command: string, options: { cwd: string; env?: Record<string, string>; timeoutMs: number; logFile?: string }): Promise<Shell> => new Promise(resolve => {
  // 自成一个进程组：超时时连它起的命令（boxci、ssh）一起结束。
  const child = spawn('/bin/bash', ['-c', command], { cwd: options.cwd, env: { ...childEnv(), ...options.env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const file = options.logFile ? createWriteStream(options.logFile) : undefined
  file?.on('error', () => {})
  let output = ''
  const keep = (text: string) => { output = (output + text).slice(-OUTPUT_CHARS); file?.write(text) }
  child.stdout.on('data', (chunk: Buffer) => keep(chunk.toString())); child.stderr.on('data', (chunk: Buffer) => keep(chunk.toString()))
  const timer = setTimeout(() => {
    keep(`\n超过 ${Math.round(options.timeoutMs / 60_000)} 分钟，已结束`)
    try { process.kill(-child.pid!, 'SIGTERM') } catch { child.kill() }
  }, options.timeoutMs)
  const done = (result: Shell) => { clearTimeout(timer); file ? file.end(() => resolve(result)) : resolve(result) }
  child.on('error', error => { keep(`\n${error.message}`); done({ code: null, output }) })
  child.on('close', code => done({ code, output }))
})

/** 开会话时交代给 agent 的话：做什么、在哪做、怎么回报。 */
export function brief(work: Omit<Work, 'folder'>, hub = DEFAULT_HUB): string {
  const short = work.ticketId.slice(0, 8)
  const cmd = `${hub === DEFAULT_HUB ? '' : `BRUMA_URL=${hub} `}bruma report ${short}`
  return [
    `这是 bruma 中台派给你的工单 ${short}：${work.title}`,
    `要做的事：\n${work.scope}`,
    work.branch ? `当前目录是这张单专用的 worktree（分支 ${work.branch}），只在这里改。` : '当前目录是这张单专用的空目录。',
    [
      '拿不准时怎么办（用户不在旁边，少打扰他）：',
      '- 一般的选择（实现方式、普通功能、普通 bug）：按你推荐的方案直接做，不停下来问；做了哪些假设、放弃了哪些方案，写进 PR 描述的“假设与放弃的方案”一段（没有 PR 就写进做完的回报）。',
      '- 线上急需修复的 bug：先做能恢复服务的最小修复，照常开 PR；只有修复本身要做高风险的事才问。',
      '- 值得用户知道、做错了能回滚的决定：提问时带 --default <你推荐的选项>，3 小时没人答就按默认继续，到时会有消息告诉你。',
      '- 高风险、不可逆的（删数据、数据迁移、停服、花钱、对外发消息、密钥或权限、改对外接口）：必须问，不带 --default，等用户回答。',
      '- 问的时候用户不在上下文里：blocked 的摘要写清卡在哪，问题写清背景和每个选项的后果，让没看过这张单的人也能答；选项本身写短，他要原样回复。',
    ].join('\n'),
    [
      '做的过程中必须用 bruma 命令回报，中台靠它知道进度：',
      `- 有阶段性进展：${cmd} progress "<一句话>"`,
      work.headless
        ? `- 按上面要问用户时：中途没人回答你。${cmd} blocked "<卡在哪>" --question "<问题>" --option "<选项一>" --option "<选项二>" [--default "<推荐的选项>"]，然后结束这一轮；回答（或到点的默认）到了会接着这个会话交给你`
        : `- 按上面要问用户时：${cmd} blocked "<卡在哪>" --question "<问题>" --option "<选项一>" --option "<选项二>" [--default "<推荐的选项>"]，然后停下等；回答（或到点的默认）会作为新消息发到这个对话里`,
      work.repo && work.branch
        ? `- 改完：提交、推送分支 ${work.branch}，用 gh 在 ${work.repo} 开 PR（不要开草稿，不要自己合并；描述写清要做的事、怎么验证的、假设与放弃的方案），然后 ${cmd} ready "<结果>，<PR 链接>"。`
          + '提交和 PR 的标题用英文的 Conventional Commits（`feat: …`、`fix(scope): …`），PR 描述用中文'
        : `- 做完：${cmd} ready "<结果，有 PR 就附链接>"`,
      `- 做不了：${cmd} failed "<原因>"`,
      '不要用 bruma request 把这件事或其中一部分再交给中台，自己做完。',
    ].join('\n'),
    work.repo && work.branch
      ? work.delivery
        ? '你只管开发到开出 PR。审查、检查、合并、发布由交付流程负责；没过时意见会发回给你，修好推送后再报一次做完（附 PR 链接）。'
        : '你只管开发到开出 PR，附链接报 ready 后工单结束。这个项目没有启用自动交付，后续由用户按项目自己的流程处理；不要自行合并或发布。'
      : '',
  ].filter(Boolean).join('\n\n')
}

/** 一张单最近一条回报的样子，用来看这一轮里它自己回报过没有。 */
const reportKey = (ticket: any): string => {
  const report = ticket.assignments?.at(-1)?.report
  return report ? `${report.state}|${report.summary}|${report.at}` : ''
}

export class Executor {
  private readonly hubUrl: string
  private readonly almaUrl: string
  private readonly options: ExecutorOptions
  private readonly send: typeof fetch
  private readonly run: (command: string, args: string[]) => Promise<string>
  private readonly log: (line: string) => void
  private readonly codex: Codex
  private readonly herdr: Herdr
  private readonly shell: NonNullable<ExecutorOptions['shell']>
  /** 这四项见 `InFlight`。 */
  private readonly runs: InFlight['runs']
  private readonly held: InFlight['held']
  private readonly delivering: InFlight['delivering']
  private readonly lanes: InFlight['lanes']
  /** 交付接连出错的 PR 从什么时候开始出错；走完一趟就清掉。 */
  private readonly failing = new Map<string, number>()
  /** 查绕过交付时看过的 PR 和提交。 */
  private readonly audited = new Set<string>()
  /** 看到会话在干活时，那张单最近一条回报是什么；会话停下时对不上，说明它回报过。 */
  private readonly working = new Map<string, string>()
  /** 上一次检查就停着没回报的单；连着两次才报，避开刚开、刚收到消息那一下。 */
  private readonly suspect = new Set<string>()
  /** 结束后会话已经收掉的工单，不用再查。 */
  private readonly tidied = new Set<string>()
  /** 上次报给中台的项目（JSON），没变就不再报；重连中台后清掉，再报一次。 */
  private reported: string | undefined
  /** 记过日志的项目配置错误。 */
  private readonly problems = new Set<string>()
  /** 各仓库上次拉 main 的时间，扫项目时用。 */
  private readonly fetched = new Map<string, number>()
  /** 已合并、不用再管发布的 PR（上线了、没走交付），免得每次查 GitHub 都去问一遍。 */
  private readonly settled = new Set<string>()
  /** 已合并、发布试满了还没成的 PR：等你处理，比它早合并的也不再自动发布。 */
  private readonly exhausted = new Set<string>()
  /** 已经提醒过的“打回没人改”（按 PR、头提交、日期），免得每次查 GitHub 都去问中台。 */
  private readonly reminded = new Set<string>()
  /** 报过“已关闭”的 PR，免得每次查 GitHub 都去报一遍。 */
  private readonly closed = new Set<string>()
  /** 记过日志的、从别人的分叉开的 PR。 */
  private readonly foreign = new Set<string>()
  private readonly handoff: string
  private readonly now: () => number
  /** 兼任通知发送方时才有。 */
  /** 上线后告诉 herdr 里派活的会话。 */
  private readonly dispatch: Dispatch
  /** Alma 换了版本就查一遍它的接口。 */
  private readonly alma: ReturnType<typeof almaWatch>
  private queue: Promise<void> = Promise.resolve()

  constructor(options: ExecutorOptions) {
    this.options = options
    this.hubUrl = (options.hub ?? DEFAULT_HUB).replace(/\/+$/, '')
    this.almaUrl = (options.alma ?? 'http://localhost:23001').replace(/\/+$/, '')
    this.send = options.send ?? fetch
    this.run = options.run ?? runCommand
    this.shell = options.shell ?? runShell
    this.codex = options.codex ?? codexRunner('codex', childEnv)
    this.herdr = waking(options.herdr ?? hcHerdr(this.run), options.sleep ?? almaSleep(this.almaUrl, this.send), { log: line => { this.log(line) }, ...(options.pause ? { pause: options.pause } : {}) })
    this.log = options.log ?? (line => { console.log(line) })
    this.handoff = options.handoffDir ?? handoffDir()
    this.now = options.now ?? Date.now
    const inFlight = options.inFlight ?? { runs: new Map(), held: new Map(), delivering: new Set(), lanes: new Map() }
    this.runs = inFlight.runs; this.held = inFlight.held; this.delivering = inFlight.delivering; this.lanes = inFlight.lanes
    this.dispatch = new Dispatch({ herdr: this.herdr, threads: () => leadThreads(options.leads), archive: options.archive ?? almaArchive(this.almaUrl, this.send),
      handoff: this.handoff, now: this.now, log: this.log,
      notice: (key, text) => this.notice(key, text), stage: record => this.stageOf(record) })
    this.alma = almaWatch({ version: options.almaVersion ?? installedAlma(), probes: almaProbes(this.almaUrl, this.send, options.leads), alive: almaAlive(this.almaUrl, this.send),
      ...(options.almaState ? { file: options.almaState } : {}), log: line => { this.log(line) } })
  }

  private async call(base: string, method: string, path: string, body?: unknown): Promise<any> {
    const response = await this.send(base + path, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const data = await response.json().catch(() => ({})) as any
    if (!response.ok || data?.error) throw new Error(`${path}：${data?.error?.message ?? `HTTP ${response.status}`}`)
    return data
  }
  private hub(method: string, path: string, body?: unknown) { return this.call(this.hubUrl, method, path, body) }
  private async report(ticketId: string, state: string, summary: string, question?: string): Promise<void> {
    await this.hub('POST', `/tickets/${ticketId}/report`, { state, summary, ...(question ? { question } : {}) })
  }
  /** 会话里该用的回报命令。 */
  private command(ticketId: string): string {
    return `${this.hubUrl === DEFAULT_HUB ? '' : `BRUMA_URL=${this.hubUrl} `}bruma report ${ticketId.slice(0, 8)}`
  }
  private chats(): Promise<Map<string, Pane>> { return this.herdr.panes() }
  /**
   * 开完会话向 Alma 核对一次：它列不出这个会话，手机上就看不到、接管不了。Alma 靠标签认工作区的做法没有文档，
   * 它升级改了的话这里最先知道。Alma 没开时核对不了，只记一笔。
   */
  private async visible(pane: string, work: Work): Promise<void> {
    let listed: string[]
    try {
      const { workspaces } = await this.call(this.almaUrl, 'GET', '/api/herdr/workspaces') as { workspaces: { chats: { pane_id: string }[] }[] }
      listed = workspaces.flatMap(workspace => workspace.chats).map(chat => chat.pane_id)
    } catch (error) { this.log(`没能向 Alma 核对会话 ${pane} 看不看得到：${error instanceof Error ? error.message : error}`); return }
    if (listed.includes(pane)) return
    this.log(`Alma 里看不到会话 ${pane}（工单 ${work.ticketId.slice(0, 8)}）`)
    await this.notice(`herdr-invisible|${new Date().toISOString().slice(0, 10)}`,
      `${tag(work.project)}**中台开的 herdr 会话在 Alma 里看不到**（${work.title}）\n\n工单 ${work.ticketId.slice(0, 8)} 的会话在做，但手机上接管不了；在 Mac 上用 \`hc attach ${pane.replace(/^hc:/, '')}\` 看。`)
  }
  /**
   * 开一个新会话交代这张单，返回会话编号。先开空会话：agent 进新目录会先问信不信任这个目录，
   * 带着任务开的话，任务后面的回车会把默认的“不信任，退出”选上。这里看到这一问就替你选信任
   * （只限执行方自己建的目录），等 agent 就绪再发任务。
   * 会话没开起来（herdr 超时、agent 一直没就绪）：关掉重开，最多再开 2 次；第 3 次还不行告诉用户再抛出。停在信任确认上等你点的不算没开起来。
   */
  private async open(work: Work, extra?: string): Promise<string> {
    let pane: string
    for (let attempt = 1; ; attempt++) {
      let opened: string | undefined
      try {
        opened = await this.herdr.open({ cwd: work.directory, agent: work.agent, folder: work.folder, labels: { [TICKET_LABEL]: work.ticketId.slice(0, 8) } })
        await this.settleIn(opened, work.directory.startsWith(this.options.workRoot))
        pane = opened
        break
      } catch (error) {
        if (error instanceof TrustNeeded) throw error
        if (opened) await this.herdr.close(opened)
        const why = error instanceof Error ? error.message : String(error)
        if (attempt >= MAX_OPENS) {
          await this.notice(`${work.ticketId}|open`, `${tag(work.project)}**中台派的活开了 ${MAX_OPENS} 次会话都没起来**（${work.title}）\n\n工单 ${work.ticketId.slice(0, 8)}：${why.split('\n')[0]!.slice(0, 60)}。看一下 herdr（\`hc server status\`），好了以后中台会再派。`).catch(() => {})
          throw error
        }
        this.log(`工单 ${work.ticketId.slice(0, 8)} 的会话第 ${attempt} 次没开起来，关掉重开：${why}`)
      }
    }
    await this.tell(pane, brief(work, this.hubUrl) + (extra ? `\n\n${extra}` : ''))
    await this.visible(pane, work).catch(error => { this.log(`核对会话 ${pane} 时出错：${error instanceof Error ? error.message : error}`) })
    return pane
  }
  /** 等刚开的会话里 agent 就绪；停在信任确认上时，`own`（执行方自己建的目录）才替你选信任。 */
  private async settleIn(pane: string, own: boolean): Promise<void> {
    const pause = this.options.pause ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    // agent 刚起来、信任确认还没画出来时，herdr 就会报它空闲；所以先看屏幕，并且连着两次都就绪才算。
    // 信任确认只认屏幕、不管 hc 认没认出 agent：shell 里起的 codex 过这一问之前，hc 报的是 shell。
    for (let waited = 0, ready = 0; ready < 2; waited += 1_000) {
      if (waited >= (this.options.readyMs ?? 60_000)) throw new Error(`会话 ${pane} 一直没准备好，任务没发出去`)
      const text = await this.herdr.read(pane)
      const chat = (await this.chats()).get(pane)
      if (TRUST.test(text)) {
        if (!own) throw new TrustNeeded(pane)
        ready = 0; await this.trust(pane, text)
      }
      else ready = chat?.agent && chat.status === 'idle' ? ready + 1 : 0
      if (ready < 2) await pause(1_000)
    }
  }
  /**
   * 回答屏幕上的信任确认，直接按键：找到光标所在的那一项和“Yes”（新版 Codex 是“Trust and continue”）那一项，
   * 按上下键移过去再回车。Claude Code 的光标是 ❯，Codex 的是 ›。
   */
  private async trust(pane: string, screen: string): Promise<void> {
    const lines = screen.split('\n')
    const yes = lines.findLastIndex(line => /^\s*[❯›>]?\s*(\d+\.\s*)?(yes\b|trust and continue\b)/i.test(line))
    const cursor = lines.findIndex((line, index) => Math.abs(index - yes) <= 5 && /^\s*[❯›>]\s*\S/.test(line))
    if (yes === -1 || cursor === -1) throw new Error(`会话 ${pane} 的信任确认里找不到“Yes”或光标`)
    const keys = [...Array<string>(Math.abs(yes - cursor)).fill(yes > cursor ? 'down' : 'up'), 'enter']
    await this.herdr.keys(pane, keys)
    this.log(`已替你信任 ${pane} 所在的目录（${lines[yes]!.trim()}）`)
  }
  private tell(pane: string, text: string): Promise<void> { return this.herdr.send(pane, text) }
  /**
   * 交给原会话：它还在就发进去，返回 true。被 Alma 休眠了先叫醒；叫不醒按不在了办，返回 false，由调用方另开：
   * 这两处的话是从中台取走了才发的，不能因为叫不醒就丢了。
   */
  private async reach(pane: string, text: string): Promise<boolean> {
    const chat = (await this.chats()).get(pane)
    if (!chat?.agent) return false
    if (chat.asleep && !await this.herdr.wake!(pane).then(() => true, () => false)) return false
    await this.tell(pane, text)
    return true
  }

  /** 有项目的单在项目里开 worktree，分支 bruma/<前8位>；目录已在就沿用。只留本机的 CLAUDE.md、ROADMAP 从项目目录链进去。 */
  private async prepare(ticketId: string, path: string | null): Promise<{ directory: string; branch?: string }> {
    const short = ticketId.slice(0, 8)
    const directory = join(this.options.workRoot, short)
    if (!path) { mkdirSync(directory, { recursive: true }); return { directory } }
    const branch = `bruma/${short}`
    const link = () => linkLocalDocs(args => this.run('git', args), path, directory)
    if (existsSync(directory)) { await link(); return { directory, branch } }
    mkdirSync(this.options.workRoot, { recursive: true })
    // 先拉一次远端：本地的 origin/main 可能还停在上一张单合并之前，从旧的开分支，合并时就会冲突。拉不到（没网）就用本地的。
    await this.run('git', ['-C', path, 'fetch', 'origin']).catch(error => { this.log(`拉取 ${path} 的远端失败，用本地的：${error instanceof Error ? error.message : error}`) })
    const base = await this.run('git', ['-C', path, 'rev-parse', '--abbrev-ref', 'origin/HEAD']).then(out => out.trim(), () => 'HEAD')
    const exists = await this.run('git', ['-C', path, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).then(() => true, () => false)
    await this.run('git', ['-C', path, 'worktree', 'add', ...(exists ? [directory, branch] : ['-b', branch, directory, base])])
    await link()
    return { directory, branch }
  }

  /** 一个工作目录属于哪个项目目录：worktree 算到主仓库头上；不是仓库就是它自己。 */
  private async folderOf(directory: string): Promise<string> {
    const common = await this.run('git', ['-C', directory, 'rev-parse', '--path-format=absolute', '--git-common-dir']).then(out => out.trim(), () => '')
    return common.endsWith('/.git') ? common.slice(0, -'/.git'.length) : directory
  }

  /** 领一条活交给 herdr。上回开过会话、会话还在的（重试、退回），接着在原会话里做。 */
  async take(): Promise<void> {
    const { job } = await this.hub('POST', '/jobs/claim', { worker: this.options.worker, host: this.options.host })
    if (!job) return
    const { directory, branch } = await this.prepare(job.ticketId, job.path)
    const headless = job.mode === 'headless'
    const work: Work = { ticketId: job.ticketId, title: job.title, scope: job.scope, agent: headless ? 'codex' : job.agent, directory, branch, folder: job.path ?? directory,
      repo: job.repo ?? undefined, headless, project: job.project ?? undefined, delivery: job.delivery === true }
    if (headless) {
      const previous: string | undefined = job.execution?.host === this.options.host && job.execution?.session?.startsWith(CODEX) ? job.execution.session : undefined
      // 重试、退回：接着原来的会话做。
      const round = previous
        ? await this.round(job.ticketId, directory, `中台把工单 ${job.ticketId.slice(0, 8)} 又交回给你：\n\n${job.scope}\n\n接着做，照旧用 bruma report 回报。`, previous.slice(CODEX.length))
        : await this.round(job.ticketId, directory, brief(work, this.hubUrl))
      await this.hub('POST', `/tickets/${job.ticketId}/started`, { assignmentId: job.assignmentId,
        execution: { host: this.options.host, session: CODEX + round.session, directory, agent: 'codex', ...(branch ? { branch } : {}) } })
      round.watch()
      this.log(`开工 ${job.ticketId.slice(0, 8)}（无头 codex，会话 ${round.session}）：${job.title}`)
      return
    }
    const previous: string | undefined = job.execution?.host === this.options.host ? job.execution?.session : undefined
    const pane = previous && await this.reach(previous, `中台把工单 ${job.ticketId.slice(0, 8)} 又交回给你：\n\n${job.scope}\n\n接着做，照旧用 bruma report 回报。`)
      ? previous : await this.open(work)
    await this.hub('POST', `/tickets/${job.ticketId}/started`, { assignmentId: job.assignmentId,
      execution: { host: this.options.host, session: pane, directory, agent: job.agent, ...(branch ? { branch } : {}) } })
    this.log(`开工 ${job.ticketId.slice(0, 8)}（${job.agent}，会话 ${pane}）：${job.title}`)
  }

  /** 把中台转来的新消息（多半是你的回答）发进原会话；会话没了就在原目录开一个新的。 */
  async deliver(ticketId: string): Promise<void> {
    const { ticket } = await this.hub('GET', `/tickets/${ticketId}`)
    const execution = ticket.execution
    if (!execution?.session || execution.host !== this.options.host) return
    const { inputs } = await this.hub('POST', `/tickets/${ticketId}/inputs`) as { inputs: { text?: string }[] }
    const said = inputs.map(input => input.text).filter(Boolean).join('\n\n')
    if (!said) return
    await this.say(ticket, `中台转来新消息（工单 ${ticketId.slice(0, 8)}）：\n\n${said}\n\n看完接着做，照旧用 bruma report 回报。`)
  }

  /**
   * 把一段话交给这张单的会话。herdr 会话直接发进去，会话不在了就在原目录开新的；
   * 无头的接着原会话跑一轮，正跑着就等这一轮结束。
   */
  private async say(ticket: any, message: string): Promise<void> {
    const execution = ticket.execution
    if (execution.session.startsWith(CODEX)) {
      if (this.runs.has(ticket.id)) { this.held.set(ticket.id, [...this.held.get(ticket.id) ?? [], message]); return }
      ;(await this.round(ticket.id, execution.directory, message, execution.session.slice(CODEX.length))).watch()
      return
    }
    if (await this.reach(execution.session, message)) return
    const pane = await this.open({ ticketId: ticket.id, title: ticket.title, scope: ticket.mandate.scope, agent: execution.agent ?? 'claude', directory: execution.directory, branch: execution.branch,
      folder: await this.folderOf(execution.directory) }, `原来的会话已经不在了，这是新开的。${message}`)
    await this.hub('POST', `/tickets/${ticket.id}/started`, { execution: { session: pane } })
  }

  /**
   * 起一轮无头的 codex（`resume` 时接着那个会话），会话开出来就返回。调用方记好开工后再 `watch()`：
   * 这一轮结束时，有等着的消息就接着交给它；它没回报结果的，按退出码替它报。
   */
  private async round(ticketId: string, directory: string, prompt: string, resume?: string): Promise<{ session: string; watch: () => void }> {
    const { ticket } = await this.hub('GET', `/tickets/${ticketId}`)
    const before = reportKey(ticket)
    const run = this.codex({ directory, prompt, resume })
    this.runs.set(ticketId, run)
    let session: string
    try { session = await run.session } catch (error) { this.runs.delete(ticketId); run.stop(); throw error }
    const watch = () => { void run.done.then(result => this.enqueue(() => this.ended(ticketId, directory, session, before, result))) }
    return { session, watch }
  }
  private async ended(ticketId: string, directory: string, session: string, before: string, result: CodexResult): Promise<void> {
    this.runs.delete(ticketId)
    const held = this.held.get(ticketId)
    if (held?.length) {
      this.held.delete(ticketId)
      ;(await this.round(ticketId, directory, held.join('\n\n'), session)).watch()
      return
    }
    const { ticket } = await this.hub('GET', `/tickets/${ticketId}`)
    const report = ticket.assignments.at(-1)?.report
    if (ticket.ended || (reportKey(ticket) !== before && report && report.state !== 'progress')) return
    if (result.code === 0) await this.report(ticketId, 'ready', result.last.slice(0, 2000) || '这一轮做完了，没有留下最后的回复')
    else await this.report(ticketId, 'failed', `无头的 codex 异常结束（退出码 ${result.code}），输出的最后几行：\n${result.tail.slice(-1500)}`)
    this.log(`无头会话结束没回报，已按退出码 ${result.code} 替它报：${ticketId.slice(0, 8)}`)
  }

  /** 中台说这张单不用做了：告诉会话停下。会话自己报了做完、做不了的，是它自己收的工，不去打扰。 */
  async halt(ticketId: string, reason: string, assignmentId?: string): Promise<void> {
    const { ticket } = await this.hub('GET', `/tickets/${ticketId}`)
    const stopped = ticket.assignments.find((item: { id: string }) => item.id === assignmentId) ?? ticket.assignments.at(-1)
    if (FINISHED.includes(stopped?.report?.state)) return
    if (ticket.execution?.session?.startsWith(CODEX)) { this.held.delete(ticketId); this.runs.get(ticketId)?.stop(); return }
    const session = ticket.execution?.host === this.options.host ? ticket.execution?.session : undefined
    // 被 Alma 休眠了的不叫醒：它本来就没在干活，为一句“停下”起一个 agent 不值。
    const chat = session ? (await this.chats()).get(session) : undefined
    if (session && chat?.agent && !chat.asleep) await this.tell(session, `工单 ${ticketId.slice(0, 8)} 已停止：${reason}。停下手上的事，不用再回报。`)
  }

  /** 会话停了，最近一条回报却还是它开始干活前那条（或者根本没回报过），连着两次看到就替它报“停了没回报”，等你看。 */
  async check(): Promise<void> {
    const { tickets } = await this.hub('GET', '/tickets') as { tickets: any[] }
    const mine = tickets.filter(ticket => ticket.execution?.host === this.options.host && ticket.execution?.session
      && !(ticket.attention && !ticket.attention.answer) && !SETTLED.includes(ticket.report?.state) && !this.delivering.has(ticket.id))
    if (!mine.length) return
    const chats = mine.some(ticket => !ticket.execution.session.startsWith(CODEX)) ? await this.chats() : new Map<string, Pane>()
    for (const ticket of mine) {
      if (ticket.execution.session.startsWith(CODEX)) {
        // 无头的会话结束时会自己补报；跑着的进程不在了（比如 Alma 重启带走了它）才要你看。
        if (this.runs.has(ticket.id)) { this.suspect.delete(ticket.id); continue }
        if (!this.suspect.has(ticket.id)) { this.suspect.add(ticket.id); continue }
        this.suspect.delete(ticket.id)
        await this.report(ticket.id, 'blocked', '无头的 codex 会话已经不在了，没有回报',
          `工单的无头会话（${ticket.execution.session}）已经不在了，没有回报。你去看一眼；或者回一句话，我接着原会话交给它。`)
        this.log(`无头会话不在了没回报，已替它报：${ticket.short} ${ticket.title}`)
        continue
      }
      const chat = chats.get(ticket.execution.session)
      const latest = ticket.report ? `${ticket.report.state}|${ticket.report.summary}` : ''
      if (chat?.agent && !STOPPED.includes(chat.status ?? '')) { this.working.set(ticket.id, latest); this.suspect.delete(ticket.id); continue }
      const quiet = this.working.has(ticket.id) ? this.working.get(ticket.id) === latest : !ticket.report || ticket.report.state === 'progress'
      if (!quiet) { this.working.delete(ticket.id); this.suspect.delete(ticket.id); continue }
      if (!this.suspect.has(ticket.id)) { this.suspect.add(ticket.id); continue }
      this.working.delete(ticket.id); this.suspect.delete(ticket.id)
      const where = chat?.agent ? `停在“${chat.status}”` : '已经不在了'
      await this.hub('POST', `/tickets/${ticket.id}/report`, { state: 'blocked', summary: `herdr 会话${where}，没有回报`,
        question: `工单的 herdr 会话（${ticket.execution.session}）${where}，没有回报。你去看一眼；或者回一句话，我转给它接着做。` })
      this.log(`会话停了没回报，已替它报：${ticket.short} ${ticket.title}`)
    }
  }

  /**
   * 工单结束一阵子之后，收掉它名下的 herdr 会话：每个会话挂着一个 agent 进程，不收的话越积越多。
   * 只收带着这张工单标签的；会话编号和续接命令都记在开发线上（`bruma line <项目>`），收掉后还能接着做。
   */
  async tidy(): Promise<void> {
    const { tickets } = await this.hub('GET', '/tickets?all') as { tickets: any[] }
    const linger = this.options.lingerMs ?? 30 * 60_000
    for (const ticket of tickets) {
      const session: string | undefined = ticket.execution?.session
      if (!ticket.ended || this.tidied.has(ticket.id) || ticket.execution?.host !== this.options.host || !session || session.startsWith(CODEX)) continue
      if (Date.now() - Date.parse(ticket.ended.at) < linger) continue
      for (const pane of await this.herdr.labelled(TICKET_LABEL, ticket.short)) {
        await this.herdr.close(pane)
        this.log(`工单 ${ticket.short} 已结束，收掉会话 ${pane}：${ticket.title}`)
      }
      this.tidied.add(ticket.id)
    }
  }
  /** 本机结束满半小时（和收会话同一个时限）的工单的分支：清理时一起清，没清成的下一遍接着看。 */
  private async finished(): Promise<Set<string>> {
    const { tickets } = await this.hub('GET', '/tickets?all') as { tickets: any[] }
    const linger = this.options.lingerMs ?? 30 * 60_000
    return new Set(tickets.filter(ticket => ticket.ended && ticket.execution?.host === this.options.host && ticket.execution?.branch
      && Date.now() - Date.parse(ticket.ended.at) >= linger).map(ticket => ticket.execution.branch as string))
  }

  /** 工单的 agent 报了做完、摘要里附了 PR，中台广播过来：交付这个 PR。 */
  async ship(ticketId: string): Promise<void> {
    const { ticket } = await this.hub('GET', `/tickets/${ticketId}`)
    const { pr, reviewer } = await this.hub('GET', `/tickets/${ticketId}/delivery`) as { pr: PullRequest | null; reviewer: Reviewer }
    if (!pr || ticket.ended || ticket.execution?.host !== this.options.host || !ticket.execution?.directory) return
    await this.deliverPr({ ticket, pr: { ...pr, ...(ticket.project ? { project: ticket.project } : {}) }, reviewer, local: ticket.execution.directory })
  }

  /**
   * 定时查 GitHub：这台机器上登记了仓库、main 上放了交付配置的项目，开着的非草稿 PR 都去交付。
   * 不管 PR 是谁开的（中台派的会话、你在 Claude Code 里、Mac Alma 的 herdr），开出非草稿 PR 就算开发完了；
   * 只认头分支在本仓库里的，从别人的分叉开的留给你自己处理。
   */
  async scan(): Promise<void> {
    await this.discover().catch(error => { this.log(`报项目给中台出错：${error instanceof Error ? error.message : error}`) })
    const { projects } = await this.hub('GET', `/projects?host=${encodeURIComponent(this.options.host)}`) as { projects: Project[] }
    const deliveryProjects = projects.filter(project => project.delivery)
    // 审批属于自动交付，不读取普通登记项目的 PR 决定。
    await this.approvals(deliveryProjects).catch(error => { this.log(`取飞书上的放行出错：${error instanceof Error ? error.message : error}`) })
    const considered: Promise<void>[] = []
    /** 这一轮开头还开着的 PR：它们这一轮刚交付过，合并后没发成的下一轮再接着发。 */
    const fresh = new Set<string>()
    // 只细查有动静的项目：每个项目细查一遍要问 GitHub 十来次，十几个项目每 90 秒都问，一小时就超过账号的 5000 次额度。
    const watched = await this.active(deliveryProjects)
    for (const project of watched) {
      try {
        const pulls = JSON.parse(await this.run('gh', ['api', `repos/${project.repo}/pulls?state=open&per_page=50`])) as any[]
        for (const pull of pulls) fresh.add(`${project.repo}#${pull.number}`)
        const configured = new Map<string, boolean>()
        await this.forget(project.repo, pulls, project.path)
        // 打回时交付把 PR 转成了草稿（贴着打回的标签）：照样看，推了新提交就转回正式再交付。你自己开的草稿不碰。
        for (const pull of pulls.filter(item => !item.draft || returnedLabel(item))) {
          if (!ownBranch(project.repo, pull)) { this.stranger(`${project.repo}#${pull.number}`); continue }
          const base = pull.base.ref as string
          if (!configured.has(base)) configured.set(base, await this.delivery(pullOf(project, pull), project.reviewer, project.path).hasDelivery(base))
          if (configured.get(base)) considered.push(this.consider(project, pull).catch(error => { this.log(`看 ${project.repo}#${pull.number} 出错：${error instanceof Error ? error.message : error}`) }))
        }
      } catch (error) { this.log(`查 ${project.repo} 的 PR 出错：${error instanceof Error ? error.message : error}`) }
      await this.audit(project.repo!, project.path, project.name)
    }
    // 等这一轮看到的都交付完再返回；下一轮撞上还在交付的 PR 会跳过它。
    await Promise.all(considered)
    // 开着的都交付完了，再看已合并却没上线的：免得和这一轮正在合并、发布的 PR 抢着发。
    const again: Promise<void>[] = []
    for (const project of watched) {
      again.push(...await this.republish(project, fresh).catch(error => { this.log(`查 ${project.repo} 已合并的 PR 出错：${error instanceof Error ? error.message : error}`); return [] }))
    }
    await Promise.all(again)
    // 每小时把各项目本机上已经合并的分支和 worktree 清一遍：你在 GitHub 上手动合并的、交付那一下没清成的、结束了的工单的，都靠这里。
    for (const project of deliveryProjects) {
      if (this.now() - (this.swept.get(project.repo) ?? 0) < SWEEP_MS) continue
      this.swept.set(project.repo, this.now())
      await this.cleanup(project.repo, project.path)
    }
    // 再看有没有 bruma ship 直接合入、还没上线的小改动。排在后面：同一个仓库的发布一个一个来。
    await Promise.all(watched.map(project => this.publishDirect(project).catch(error => { this.log(`查 ${project.repo} 直接合入的提交出错：${error instanceof Error ? error.message : error}`) })))
  }
  /** 扫本机的项目，有变化才整份报给中台；配置写错的同一句只记一次日志。 */
  async discover(): Promise<void> {
    if (!this.options.projectsRoot) return
    const { projects: root, owners, exclude } = parseSettings({ projectsRoot: this.options.projectsRoot, owners: this.options.owners, exclude: this.options.exclude })
    const { projects, problems } = await discover(root, dir => this.run('git', ['-C', dir, 'remote', 'get-url', 'origin']), async dir => {
      // 读默认分支（GitHub 上设的，多数是 main，也有另设的）上的配置：本机检出常停在功能分支上。
      // 每个仓库最多 10 分钟问一次默认分支、拉一次它，拉不到就用上次拉到的；顺带让本机的 origin/HEAD 跟上，开工单分支、拦截都认它。
      if (Date.now() - (this.fetched.get(dir) ?? 0) > FETCH_MAIN_MS) {
        this.fetched.set(dir, Date.now())
        await this.run('git', ['-C', dir, 'remote', 'set-head', 'origin', '--auto']).catch(() => {})
        await this.run('git', ['-C', dir, 'fetch', '-q', 'origin', await this.branchOf(dir)]).catch(() => {})
      }
      return await this.run('git', ['-C', dir, 'show', `origin/HEAD:${PROJECT_FILE}`]).catch(() => undefined)
    }, { owners, exclude })
    for (const problem of problems) if (!this.problems.has(problem)) { this.problems.add(problem); this.log(`项目配置有误，没报给中台：${problem}`) }
    const report = JSON.stringify(projects)
    if (report === this.reported) return
    await this.hub('POST', '/projects', { host: this.options.host, projects })
    this.reported = report
    this.log(`报给中台的项目：${projects.map(item => item.name).join('、') || '（没有）'}`)
  }
  /** 查这两天有没有绕过交付合进 main 的东西，有就经 Alma 告诉你；同一样东西只说一次（按 key 去重，重启也不重说）。 */
  /** 仓库的交付分支：GitHub 上的默认分支（本机 origin/HEAD，扫项目时跟着更新）；读不到当 main。 */
  private async branchOf(dir: string): Promise<string> {
    const ref = await this.run('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'origin/HEAD']).then(out => out.trim(), () => '')
    return ref.startsWith('origin/') && ref.length > 'origin/'.length ? ref.slice('origin/'.length) : 'main'
  }
  private async audit(repo: string, path: string, name: string): Promise<void> {
    const branch = await this.branchOf(path)
    try {
      const since = new Date(Date.now() - AUDIT_WINDOW_MS).toISOString()
      for (const found of await bypasses(args => this.run('gh', args), repo, branch, since, this.audited, Date.now(), name)) {
        await this.notice(found.key, found.text, found.pr && { of: found.pr, status: found.status ?? '', tone: 'warning' })
        this.log(`发现绕过交付：${found.key}`)
      }
    } catch (error) { this.log(`查 ${repo} 有没有绕过交付出错：${error instanceof Error ? error.message : error}`) }
  }

  /**
   * 一个开着的非草稿 PR 要不要现在交付。头提交上审查、检查或合并失败过，是在等人推新提交，不重跑；
   * 审查轮数用完的等你放行，不催“还没人改”。
   */
  private async consider(project: Project, pull: any): Promise<void> {
    const pr = pullOf(project, pull)
    if (this.delivering.has(`${pr.repo}#${pr.number}`)) return
    const pendingApprovals = await this.hub('GET', '/approvals/all') as { approvals: Approval[] }
    const pendingEvaluatorDispute = pendingApprovals.approvals.some(item => item.pr === pr.repo + '#' + pr.number && item.reason === 'evaluator-dispute' && !item.consumedAt)
      || await this.delivery(pr, project.reviewer, project.path).hasOpenDispute(pendingApprovals.approvals)
    if (pendingEvaluatorDispute) {
      const ticket = await this.ticketOf(pull.head?.ref)
      await this.deliverPr({ ...(ticket ? { ticket } : {}), pr, reviewer: project.reviewer, local: ticket?.execution?.directory ?? project.path })
      return
    }
    const failed = await this.delivery(pr, project.reviewer, project.path).failedAt(pull.head.sha)
    if (failed) { await this.remind(pr, pull.head.sha, failed); return }
    // 中台派的活开的 PR（分支 bruma/<工单前8位>）：工单的 agent 报了做完才交付，还在做就等它。
    const ticket = await this.ticketOf(pull.head.ref)
    if (ticket) {
      const { pr: followed, reviewer } = await this.hub('GET', `/tickets/${ticket.id}/delivery`) as { pr: PullRequest | null; reviewer: Reviewer }
      const state = ticket.assignments.at(-1)?.report?.state
      if (followed?.number === pr.number && (state === 'ready' || state === 'waiting')) await this.deliverPr({ ticket, pr, reviewer, local: ticket.execution.directory })
      return
    }
    await this.deliverPr({ pr, reviewer: project.reviewer, local: project.path })
  }

  /** 中台派的活开的 PR（分支 bruma/<工单前8位>）对应的、在这台机器上还没结束的工单。 */
  private async ticketOf(branch: string | undefined): Promise<any> {
    const short = /^bruma\/([0-9a-f]{8})$/.exec(branch ?? '')?.[1]
    const ticket = short ? (await this.hub('GET', `/tickets/${short}`).catch(() => ({ ticket: undefined }))).ticket : undefined
    return ticket && !ticket.ended && ticket.execution?.host === this.options.host ? ticket : undefined
  }
  /**
   * 最近两天合并、走过交付、却还没上线的 PR：合并后发布出错（网络断）、超时，定时查时接着发布，不用等下一个 PR。
   * 每轮只接着发最新合并的那一个（发布的是整个 main，它上线了更早的也就上线了）：它在等重试、在发布、试满了，更早的都不动；
   * 它上线了，再一个个核对更早的，核对线上版本就算上线，不重复发布。没成的隔 10 分钟再试，最多试 3 次。
   * 顺带：最近两天关掉、没合并的 PR 报一声“已关闭”，飞书上它的主卡（有的话）不再停在打回、等放行上。
   */
  private async republish(project: Project, fresh: Set<string>): Promise<Promise<void>[]> {
    const since = this.now() - AUDIT_WINDOW_MS
    const branch = await this.branchOf(project.path)
    const closed = JSON.parse(await this.run('gh', ['api', `repos/${project.repo}/pulls?state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc&per_page=30`])) as any[]
    for (const pull of closed.filter(item => !item.merged_at && Date.parse(item.closed_at) >= since)) {
      const pr = pullOf(project, pull), name = `${pr.repo}#${pr.number}`
      if (this.closed.has(name)) continue
      this.closed.add(name)
      await this.prStatus(pr, '已关闭，没合并', 'muted')
    }
    const pulls = closed
      .filter(pull => pull.merged_at && pull.merge_commit_sha && Date.parse(pull.merged_at) >= since)
      .sort((a, b) => String(b.merged_at).localeCompare(String(a.merged_at)))
    const started: Promise<void>[] = []
    for (const pull of pulls) {
      const pr = pullOf(project, pull)
      const name = `${pr.repo}#${pr.number}`
      if (this.settled.has(name)) continue
      if (this.exhausted.has(name) || this.delivering.has(name) || fresh.has(name)) break
      const delivery = this.delivery(pr, project.reviewer, project.path)
      // 没走交付合进来的不归这里发布（查绕过交付会告诉你）。
      if (!(await delivery.delivered(pull.head.sha))) { this.settled.add(name); continue }
      const state = await delivery.publishState(pull.merge_commit_sha)
      if (state.state === 'success') { this.settled.add(name); continue }
      if (state.state === 'failure' && state.attempts >= MAX_PUBLISHES) { this.exhausted.add(name); break }
      if (state.state === 'failure' && this.now() - Date.parse(state.at ?? '') < REPUBLISH_MS) break
      const ticket = await this.ticketOf(pull.head?.ref)
      this.log(`${name} 已合并还没上线，接着发布${state.attempts ? `（第 ${state.attempts + 1} 次）` : ''}`)
      started.push(this.deliverPr({ ...(ticket ? { ticket } : {}), pr, reviewer: project.reviewer, local: ticket?.execution?.directory ?? project.path })
        .then(() => undefined).catch(error => { this.log(`接着发布 ${name} 出错：${error instanceof Error ? error.message : error}`) }))
      break
    }
    return started
  }

  /**
   * `bruma ship` 直接合入的小改动（没走 PR）、项目又要上线的：发布它并核对线上版本。
   * 从默认分支最新的提交一直往回看，只越过只改文档的提交，碰到第一个改了代码的就定：
   *   已经上线的 → 没事可做；ship 合入、核对得上的小改动 → 发布它（发布的是到它为止的整个分支，更早的也就上线了）；
   *   别的（PR 合并出来的归 PR 那条路；没有 ship 记录的是绕过，查绕过交付会告诉你；ship 的记录晚几秒才到的）→ 停下，下一轮再看。
   * 不越过核对不上的代码提交去发更早的：那样会把线上换成旧代码。也不按时间、条数截断：文档提交压了多少层、Mac 离线了多久，都找得到。
   * 没成的隔 10 分钟再试，最多 3 次，和 PR 的发布一样。
   */
  private async publishDirect(project: Project): Promise<void> {
    const branch = await this.branchOf(project.path)
    const probe = this.delivery({ repo: project.repo, number: 0, url: '', project: project.name }, project.reviewer, project.path)
    if (!(await probe.publishes(branch))) return
    for (let page = 1; ; page++) {
      const commits = JSON.parse(await this.run('gh', ['api', `repos/${project.repo}/commits?sha=${encodeURIComponent(branch)}&per_page=30&page=${page}`])) as
        { sha: string; html_url?: string; commit?: { message?: string } }[]
      if (!commits.length) return
      for (const head of commits) {
        const name = `${project.repo}@${head.sha}`
        if (this.skipped.has(name)) continue
        if (this.settled.has(name) || this.exhausted.has(name) || this.delivering.has(name)) return
        const title = String(head.commit?.message ?? '').split('\n')[0] || head.sha.slice(0, 7)
        const delivery = this.delivery({ repo: project.repo, number: 0, url: head.html_url ?? '', title, project: project.name }, project.reviewer, project.path)
        const state = await delivery.publishState(head.sha)
        if (state.state === 'success') { this.settled.add(name); return }
        if (state.state === 'failure' && state.attempts >= MAX_PUBLISHES) { this.exhausted.add(name); return }
        if (state.state === 'failure' && this.now() - Date.parse(state.at ?? '') < REPUBLISH_MS) return
        let docs = false
        this.delivering.add(name)
        try {
          const lane = (this.lanes.get(project.repo) ?? Promise.resolve()).then(async () => {
            const result = await delivery.publishDirect(head.sha, branch)
            // 只改文档的不用发布，记下来以后不再读它，往前看一个。
            if (result === 'docs') { this.skipped.add(name); docs = true; return }
            // 核对不上的、不上线的：什么都不记，下一轮从头再看（ship 的记录补上了就能发）。
            if (result === 'unverified' || result === 'offline') return
            this.log(`直接合入的 ${project.repo}@${head.sha.slice(0, 7)} 发布结束：${result.kind}${'detail' in result ? `：${result.detail}` : ''}${'unversioned' in result && result.unversioned ? `（版本号没切成：${result.unversioned}）` : ''}`)
            const outcome = this.outcomeOf(result)
            if (outcome) await this.dispatch.result(`${project.repo}@${head.sha}`, outcome).catch(error => { this.log(`派活的结果没记上：${error instanceof Error ? error.message : error}`) })
            const where = head.html_url ?? `${project.repo}@${head.sha.slice(0, 7)}`
            const mark = tag(project.name)
            if (result.kind === 'live') {
              this.settled.add(name)
              await this.notice(`${name}|live`, `${mark}**${liveHead(result)}**（${title}）\n\n小改动，检查通过后直接合入了 ${branch}${result.version ? `，线上版本 ${result.version.slice(0, 7)}` : ''}${versionNote(result)}${todoNote(result)}：${where}`)
            } else if (result.kind === 'broken') {
              this.watchUntil.set(project.repo, this.now() + WATCH_AFTER_BROKEN_MS)
              const attempt = result.attempt ?? 1
              const what = result.stage === 'publish' ? '发布' : '核对线上版本'
              if (attempt > 1 && attempt < MAX_PUBLISHES) { this.log(`${name} 第 ${attempt} 次发布没成，稍后再试`); return }
              await this.notice(`${name}|broken|${attempt}`, attempt < MAX_PUBLISHES
                ? `${mark}**小改动已合入 ${branch}，但${what}失败，${REPUBLISH_MS / 60_000} 分钟后自动再试**（${title}）\n\n${result.detail}\n\n第 ${attempt} 次，最多试 ${MAX_PUBLISHES} 次。${where}`
                : `${mark}**小改动已合入 ${branch}，但${what}试了 ${MAX_PUBLISHES} 次都没成**（${title}）\n\n${result.detail}\n\n不再自动重试，你看一眼：${where}`)
            }
          })
          this.lanes.set(project.repo, lane.catch(() => {}))
          await lane
        } finally { this.delivering.delete(name) }
        if (!docs) return
      }
    }
  }
  /** 各仓库上次看到的样子（默认分支的头提交、开着的 PR）、要盯到什么时候、上次细查的时间。 */
  private glimpsed = new Map<string, string>()
  private watchUntil = new Map<string, number>()
  private scannedAt = new Map<string, number>()
  /**
   * 这一轮哪些项目要细查。先用一次查询问清所有项目的默认分支头提交和开着的 PR（走 GraphQL，另算额度）：
   *   有等着交付的 PR（非草稿的、打回待修的）→ 细查；
   *   和上次看到的不一样（推了提交、开了 PR；执行方刚起来头一回看到也算）→ 细查，并接着盯一阵（刚推上来的提交要等一会儿才定得了：关联 PR、ship 的记录都会晚到）；
   *   发布没成、等着重试 → 盯到重试完；
   *   都不是 → 跳过，但每小时照样细查一遍兜底。
   * 这一问问不出来（GraphQL 出错）就全都细查，和以前一样。
   */
  private async active(projects: Project[]): Promise<Project[]> {
    if (!projects.length) return projects
    let glimpse: Map<string, { mark: string; waiting: boolean }>
    try { glimpse = await this.glance(projects) }
    catch (error) { this.log(`问不出各项目有没有动静，这一轮全都细查：${error instanceof Error ? error.message.slice(0, 200) : error}`); return projects }
    const now = this.now()
    return projects.filter(project => {
      const seen = glimpse.get(project.repo)
      if (!seen) return true
      const before = this.glimpsed.get(project.repo)
      this.glimpsed.set(project.repo, seen.mark)
      // 头一回看到（执行方刚起来）也当有变化：重启前刚推的提交可能还没定下来。
      if (before !== seen.mark) this.watchUntil.set(project.repo, now + WATCH_AFTER_CHANGE_MS)
      const due = seen.waiting || now < (this.watchUntil.get(project.repo) ?? 0) || now - (this.scannedAt.get(project.repo) ?? 0) >= FULL_SCAN_MS
      if (due) this.scannedAt.set(project.repo, now)
      return due
    })
  }
  /** 一次查询看所有项目：默认分支的头提交、开着的 PR（编号、是不是草稿、头提交、标签）。 */
  private async glance(projects: Project[]): Promise<Map<string, { mark: string; waiting: boolean }>> {
    const fields = 'defaultBranchRef { target { oid } } pullRequests(states: OPEN, first: 50) { nodes { number isDraft isCrossRepository headRefOid labels(first: 10) { nodes { name } } } }'
    const query = `query { ${projects.map((project, index) => {
      const [owner, name] = project.repo.split('/')
      return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields} }`
    }).join(' ')} }`
    const data = (JSON.parse(await this.run('gh', ['api', 'graphql', '-f', `query=${query}`])) as { data?: Record<string, any> }).data ?? {}
    const out = new Map<string, { mark: string; waiting: boolean }>()
    projects.forEach((project, index) => {
      const repo = data[`r${index}`]
      if (!repo) return
      // 从别人的分叉开的 PR 交付不碰：它开着、推了提交都不算动静。
      const pulls = ((repo.pullRequests?.nodes ?? []) as any[]).filter(pull => !pull.isCrossRepository).map(pull => ({ number: pull.number, draft: !!pull.isDraft, head: pull.headRefOid, labels: ((pull.labels?.nodes ?? []) as { name: string }[]).map(label => ({ name: label.name })) }))
      out.set(project.repo, { mark: JSON.stringify([repo.defaultBranchRef?.target?.oid ?? '', pulls]), waiting: pulls.some(pull => !pull.draft || returnedLabel(pull)) })
    })
    return out
  }
  /** 各仓库上次清本机分支和 worktree 的时间。 */
  private swept = new Map<string, number>()
  /** 清一个仓库本机上已合并的分支和 worktree（见 cleanup.ts），结束了的工单的分支也一起清；出错只记日志，不耽误交付。 */
  private async cleanup(repo: string, local: string): Promise<void> {
    try {
      for (const done of await sweep({ git: args => this.run('git', args), gh: args => this.run('gh', args), discard: async path => { toTrash(path) },
        processes: async () => parseProcs(await this.run(LSOF[0], LSOF.slice(1))) }, local, repo, await this.branchOf(local), await this.finished())) this.log(`清理 ${repo}：${done}`)
    } catch (error) { this.log(`清理 ${repo} 本机的分支出错：${error instanceof Error ? error.message.slice(0, 200) : error}`) }
  }
  /** 默认分支上只改了文档的提交：不用发布，找待发布的小改动时越过去。 */
  private skipped = new Set<string>()

  private delivery(pr: PullRequest, reviewer: Reviewer, local: string, progress: (text: string) => Promise<void> = async () => {}, goal?: string): Delivery {
    const pause = this.options.pause ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    const settings = parseSettings({ evaluationBox: this.options.evaluationBox, confirmPaths: this.options.confirmPaths, evaluate: this.options.evaluate })
    return new Delivery({ gh: args => this.run('gh', args), git: args => this.run('git', args), shell: this.shell, codex: this.codex, pause, progress, log: this.log,
      ...(this.options.critic ? { critic: this.options.critic } : {}),
      ...(this.options.judge ? { judge: this.options.judge } : {}),
      evaluationBox: settings.evaluationBox, confirmPaths: settings.confirmPaths,
      approvals: async () => (await this.hub('GET', '/approvals/all') as { approvals: Approval[] }).approvals,
      consumeApproval: async approval => { await this.hub('POST', '/approvals/done', { pr: approval.pr, head: approval.head, reason: approval.reason, ...(approval.testId ? { testId: approval.testId } : {}) }) },
      requestApproval: async (request, detail) => {
        const pull = JSON.parse(await this.run('gh', ['api', `repos/${pr.repo}/pulls/${pr.number}`]))
        const current = pullOf({ repo: pr.repo, name: pr.project ?? repoName(pr.repo) }, pull)
        const dispute = request.reason === 'evaluator-dispute'
        await this.prNotice(`${pr.repo}#${pr.number}|${request.reason}|${request.head ?? ''}`, current, dispute ? '评估争议等待裁决' : '等待高风险确认', detail, 'failure', { head: request.head ?? '', request })
      },
    },
      { repo: pr.repo, number: pr.number, local, workRoot: this.options.workRoot, reviewer, ...(goal ? { goal } : {}), description: pr.project ?? '', paths: [] })
  }
  /** 交付一个 PR。同一个 PR 只走一份，同一个仓库排队（交付的检出目录只有一份）。出错不找人，下次查 GitHub 时自动重试，只告诉你一声。 */
  private async deliverPr(target: Target, beforeRun?: (delivery: Delivery) => Promise<void>): Promise<Delivered | undefined> {
    const { ticket, pr } = target
    const name = `${pr.repo}#${pr.number}`
    if (this.delivering.has(name)) return
    this.delivering.add(name)
    if (ticket) this.delivering.add(ticket.id)
    let delivered: Exclude<Delivered, { kind: 'foreign' }> | undefined
    // 又来交付了（推了新提交、工单报了做完）：上回打回的交接作废。
    dropReturn(pr.repo, pr.number, this.handoff)
    try {
      const lane = (this.lanes.get(pr.repo) ?? Promise.resolve()).then(async () => {
        this.log(`开始交付 ${name}${ticket ? `（工单 ${ticket.id.slice(0, 8)}）` : ''}`)
        // 交付走到哪一步：工单的报进工单，你自己开的 PR 报给中台，飞书上它的主卡跟着换。
        const progress = ticket ? (text: string) => this.report(ticket.id, 'waiting', `${text}（${pr.url}）`) : (text: string) => this.prStatus(pr, text)
        const goal = ticket ? [ticket.title, ticket.mandate?.scope].filter(Boolean).join('\n\n') : undefined
        const delivery = this.delivery(pr, target.reviewer, target.local, progress, goal)
        await beforeRun?.(delivery)
        const result = await delivery.run()
        if (result.kind === 'foreign') { this.stranger(name); return }
        delivered = result
        await this.settle(target, result)
        this.log(`交付 ${name} 结束：${result.kind}${'detail' in result ? `：${result.detail}` : ''}${'unversioned' in result && result.unversioned ? `（版本号没切成：${result.unversioned}）` : ''}`)
        // 合并了：顺手把本机上那条分支和它的 worktree 清掉。
        if (result.kind === 'live') await this.cleanup(pr.repo, target.local)
        // 发布没成：这个项目接着盯，到点重试。
        if (result.kind === 'broken') this.watchUntil.set(pr.repo, this.now() + WATCH_AFTER_BROKEN_MS)
        if (result.kind === 'closed') return
      })
      this.lanes.set(pr.repo, lane.catch(() => {}))
      await lane
      this.failing.delete(name)
      return delivered
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const why = message.slice(0, 300)
      this.log(`交付 ${name} 出错，下次查 GitHub 时重试：${message.slice(0, 2000)}`)
      if (ticket) await this.report(ticket.id, 'waiting', `交付出错，稍后自动重试：${why}（${pr.url}）`).catch(() => {})
      // 接连出错算一回：头一次说一声（每次的说明里可能带会话编号，按说明去重会次次都发），接连出错满一小时再说一声。
      const since = this.failing.get(name) ?? this.now()
      this.failing.set(name, since)
      await this.prNotice(`${name}|error|${since}`, pr, '交付出错，稍后自动重试', `${why}\n\n${pr.url}`, 'warning').catch(() => {})
      if (this.now() - since >= STALLED_MS) {
        await this.prNotice(`${name}|stalled|${since}`, pr, `交付接连出错 ${Math.round((this.now() - since) / 60_000)} 分钟了，还在自动重试`, `最近一次：${why}\n\n${pr.url}`, 'failure').catch(() => {})
      }
      return undefined
    } finally {
      this.delivering.delete(name)
      if (ticket) this.delivering.delete(ticket.id)
    }
  }
  /**
   * 告诉你一件事；归到 PR 的带上 PR、它现在到哪一步了和颜色：飞书上这个 PR 的主卡换成这一步，通知回进主卡的话题，failure（要你动手）会 @你。
   * `approve` 是等你放行的头提交：飞书卡片上带“放行合并”按钮。PR 的通知一般用 `prNotice`，第一行由它拼。
   */
  private async notice(key: string, text: string, pr?: { of: PullRequest; status: string; tone: Tone; approve?: string; approval?: ApprovalRequest }): Promise<void> {
    await this.hub('POST', '/notices', { key, text, ...(pr ? { pr: `${pr.of.repo}#${pr.of.number}`, tone: pr.tone, state: prState(pr.of, pr.status), ...(pr.approve ? { approve: pr.approve } : {}), ...(pr.approval ? { approval: pr.approval } : {}) } : {}) })
  }
  /** PR 的通知：第一行是项目、PR 编号、状态、标题（PR 通知的第一行只在这里拼），空一行接 `detail`。 */
  private async prNotice(key: string, pr: PullRequest, status: string, detail: string, tone: Tone, approve?: string | { head: string; request: ApprovalRequest }): Promise<void> {
    await this.notice(key, `${prTag(pr)}**${status}**（${pr.title ?? `${pr.repo}#${pr.number}`}）${detail ? `\n\n${detail}` : ''}`, { of: pr, status, tone, ...(typeof approve === 'string' ? { approve } : approve ? { approve: approve.head, approval: approve.request } : {}) })
  }
  /** 报一个 PR 交付到哪一步了：飞书上的主卡跟着换，不发通知。报不上只记一笔，不耽误交付。 */
  private async prStatus(pr: PullRequest, status: string, tone: Tone = 'info'): Promise<void> {
    await this.hub('POST', '/prs', { pr: `${pr.repo}#${pr.number}`, tone, state: prState(pr, status) })
      .catch(error => { this.log(`${pr.repo}#${pr.number} 的状态没报给中台：${error instanceof Error ? error.message : error}`) })
  }
  /**
   * 你在飞书上放行了审查轮数用完的 PR：头提交没变就在它上面把审查标成通过，交付下一轮照常合并、发布；
   * 推了新提交（头提交变了）这次放行不算，告诉你一声；PR 已经不开着了就丢掉。用掉的报给中台删掉。
   */
  private async approvals(projects: Project[]): Promise<void> {
    if (!projects.length) return
    const { approvals } = await this.hub('GET', '/approvals') as { approvals: Approval[] }
    const handledEvaluatorDisputes = new Set<string>()
    for (const item of approvals) {
      const { pr: name, head, reason = 'review-limit', decision = 'approve' } = item
      const [repo = '', number = ''] = name.split('#')
      const project = projects.find(item => item.repo === repo)
      if (!project) continue
      try {
        const pull = JSON.parse(await this.run('gh', ['api', `repos/${repo}/pulls/${number}`])) as any
        let settledByDelivery = false
        const pr = pullOf(project, pull)
        const delivery = this.delivery(pr, project.reviewer, project.path)
        if (!(await delivery.hasDelivery(String(pull.base.ref)))) continue
        if (pull.state === 'open' && (pull.head?.sha === head || reason === 'evaluator-dispute')) {
          if (reason === 'evaluator-dispute') {
            const groupKey = `${name}|${head}|${item.evalRef ?? ''}`
            if (handledEvaluatorDisputes.has(groupKey)) continue
            handledEvaluatorDisputes.add(groupKey)
            const currentRef = await this.run('gh', ['api', 'repos/' + repo + '/git/ref/heads/' + pull.head.ref]).then(value => JSON.parse(value).object.sha as string, () => '')
            if (!currentRef) { this.log(`${name} 无法读取 PR 分支 head，争议决定保留待处理`); continue }
            const ticket = await this.ticketOf(pull.head?.ref)
            const decisions = approvals.filter(candidate => candidate.pr === name && candidate.head === head && candidate.reason === 'evaluator-dispute' && candidate.evalRef === item.evalRef)
            const result = await this.deliverPr({ ...(ticket ? { ticket } : {}), pr, reviewer: project.reviewer, local: ticket?.execution?.directory ?? project.path }, async current => {
              for (const decision of decisions) await current.applyApproval(decision)
            })
            if (!result || result.kind === 'unavailable' || result.kind === 'closed') continue
            for (const decision of decisions) {
              await this.hub('POST', '/approvals/done', { pr: name, head: decision.head, reason: decision.reason, ...(decision.testId ? { testId: decision.testId } : {}) })
            }
            settledByDelivery = true
          }
          else if (reason === 'review-limit' && decision === 'approve') {
            await delivery.approve(head)
            this.log(`${name} 你在飞书放行了，头提交 ${head.slice(0, 7)} 的审查标成通过`)
          } else if (reason === 'high-risk' && decision === 'confirm') {
            const ticket = await this.ticketOf(pull.head?.ref)
            const result = await this.deliverPr({ ...(ticket ? { ticket } : {}), pr, reviewer: project.reviewer, local: ticket?.execution?.directory ?? project.path }, current => current.applyApproval(item))
            if (!result || result.kind === 'unavailable' || result.kind === 'closed') continue
          } else {
            this.log(`${name} 收到不匹配的审批决定 ${reason}/${decision}，保留待处理`)
            continue
          }
        } else if (pull.state === 'open') {
          await this.prNotice(`${name}|approve|${head}`, pr, '放行没用上：放行之后又推了新提交', `这次放行不算；新提交审查轮数也用完了，会另发一张带放行按钮的卡片：${pr.url}`, 'warning')
        } else {
          const ticket = await this.ticketOf(pull.head?.ref)
          const result = await this.deliverPr({ ...(ticket ? { ticket } : {}), pr, reviewer: project.reviewer, local: ticket?.execution?.directory ?? project.path })
          if (!result || result.kind === 'closed') continue
        }
        if (!settledByDelivery) await this.hub('POST', '/approvals/done', { pr: name, head, reason, ...(item.testId ? { testId: item.testId } : {}) })
      } catch (error) { this.log(`放行 ${name} 出错，下一轮再试：${error instanceof Error ? error.message : error}`) }
    }
  }


  /**
   * Alma 换了版本就把执行方用到的 Alma 接口查一遍（alma-watch.ts）。有认不得的：递一条需求给中台开单修，再通知你。
   * 需求编号和通知的 key 都带版本，同一个版本只递一次、只说一次；没递成、没说成的不记查过，下一分钟再来。
   * 不新加机器来源：执行方只能经 HTTP 递事件，中台规定机器来源的事件不能有 HTTP 入口造得出来，所以和你交办一样经研判。
   */
  async watchAlma(): Promise<void> {
    const result = await this.alma.tick()
    if (!result) return
    const names = result.failures.map(failure => failure.name).join('、')
    if (!result.failures.length) this.log(`Alma 换到 ${result.version}，用到的接口都查过了，都认得`)
    else {
      const { ticket } = await this.hub('POST', '/requests', { id: `alma-contract-${result.version}`, title: `Alma ${result.version} 的接口跟上`, text: [
        `执行方发现：Alma 换到 ${result.version}${result.previous ? `（上次查过的是 ${result.previous}）` : ''}后，bruma 用的这些 Alma 本机接口认不得了：`,
        ...result.failures.map(failure => `- ${failure.name}：${failure.why}`),
        '',
        '在 bruma 项目里查清 Alma 改了什么（接口没有文档，读本机 Alma.app 里 alma-server 的代码），把对应的调用和 mac/executor/alma-watch.ts 里的检查一起改过来。',
      ].join('\n') }) as { ticket?: { id: string } | null }
      await this.notice(`alma-contract|${result.version}`, `${tag('bruma')}**Alma ${result.version} 有 ${result.failures.length} 个接口认不得了**（${names}）\n\n`
        + (ticket ? `已交给中台开单修（工单 ${ticket.id.slice(0, 8)}）。` : '递给了中台，这次没开成单；要修的话跟 Alma 说一声。'))
      this.log(`Alma 换到 ${result.version}，这几个接口认不得：${names}；已递给中台${ticket ? `开单 ${ticket.id.slice(0, 8)}` : '，没开成单'}`)
    }
    this.alma.remember(result)
  }
  /**
   * 第二档：Alma 换过版本、且距上次审计满 7 天，递一张调研的需求给中台（alma-watch.ts 的 `auditRequest`）。
   * 开成了单不另外通知你，结果中台会说；没开成（大模型限流时研判出错，中台不会自己重判）说一声，免得这一段就这么漏过去。
   * 递成了才记下审过，没开成的也记：同一段的需求编号一样，再递中台也只当重复。
   */
  async auditAlma(): Promise<void> {
    const audit = await this.alma.auditDue(this.now())
    if (!audit) return
    const { ticket } = await this.hub('POST', '/requests', auditRequest(audit)) as { ticket?: { id: string } | null }
    this.log(`Alma 从 ${audit.from.version} 升到 ${audit.to}，满 7 天了：${ticket ? `开了审计工单 ${ticket.id.slice(0, 8)}` : '递了审计需求，中台没开成单'}`)
    if (!ticket) await this.notice(`alma-audit|${audit.to}`, `${tag('bruma')}**Alma 升级审计没开成单**（${audit.from.version} → ${audit.to}）\n\n中台这次没接；要审的话跟 Alma 说一声“审一下 Alma 的升级”。`)
    this.alma.audited(audit, this.now())
  }

  /**
   * 交付走完一趟之后。有工单的：上线了结束工单，没过的发回原会话，要拍板的报 blocked。
   * 没工单的（你自己开的 PR）：没有会话可发回，结果和没过的意见都经 Alma 告诉你。
   */
  private async settle(target: Target, result: Delivered): Promise<void> {
    const { ticket, pr } = target
    const name = `${pr.repo}#${pr.number}`
    const outcome = this.outcomeOf(result)
    if (outcome && pr.branch) await this.dispatch.result(`${pr.repo}#${pr.branch}`, outcome).catch(error => { this.log(`派活的结果没记上：${error instanceof Error ? error.message : error}`) })
    if (result.kind === 'closed' || result.kind === 'foreign') return
    if (result.kind === 'unavailable') {
      // 检查机器在冷却或没名额：不算没过，下次查 GitHub 时再试。
      this.log(`检查机器暂时不可用，${name} 稍后重试：${result.detail.slice(0, 200)}`)
      if (ticket) await this.report(ticket.id, 'waiting', `检查机器暂时不可用，稍后自动重试（${pr.url}）`)
      else await this.prStatus(pr, '检查机器暂时不可用，稍后自动重试', 'warning')
      return
    }
    const live = result.kind === 'live' ? `已合并${result.deferred ? '，只改了文档或项目配置，跟下一次发布一起上线' : result.version ? `并上线，线上版本 ${result.version.slice(0, 7)}` : ''}${versionNote(result)}${todoNote(result)}：${pr.url}` : ''
    if (!ticket) {
      const given = result.kind === 'returned' ? await this.handBack(target, result) : ''
      const [status, detail] = result.kind === 'live' ? [result.deferred ? '已合并' : liveHead(result), live]
        : result.kind === 'returned' ? [`PR ${{ review: '审查', check: '检查', merge: '合并', evaluation: '评估' }[result.stage]}没过${result.draft ? '，已转成草稿' : ''}`, `${result.detail}\n\n${given ? `${given}\n\n` : ''}`
          + `修好推到同一个分支，会自动${result.draft ? '转回正式 PR、' : ''}重新交付：${pr.url}`]
        : result.kind === 'stuck' ? [`PR 审查 ${MAX_ROUNDS} 轮还没通过`, pr.url]
        : result.kind === 'broken' && (result.attempt ?? 1) < MAX_PUBLISHES
          ? [`PR 已合并，但${result.stage === 'publish' ? '发布' : '核对线上版本'}失败，${REPUBLISH_MS / 60_000} 分钟后自动再试`, `${result.detail}\n\n第 ${result.attempt ?? 1} 次，最多试 ${MAX_PUBLISHES} 次。${pr.url}`]
          : [`PR 已合并，但${result.stage === 'publish' ? '发布' : '核对线上版本'}试了 ${MAX_PUBLISHES} 次都没成`, `${result.detail}\n\n不再自动重试，你看一眼：${pr.url}`]
      // 中间那几次没成只记日志：第一次告诉你会自动再试，试满了再告诉你。
      if (result.kind === 'broken' && (result.attempt ?? 1) > 1 && (result.attempt ?? 1) < MAX_PUBLISHES) { this.log(`${name} 第 ${result.attempt} 次发布没成，稍后再试`); return }
      const tone: Tone = result.kind === 'live' ? result.todo ? 'failure' : 'success' : result.kind === 'returned' || (result.kind === 'broken' && (result.attempt ?? 1) < MAX_PUBLISHES) ? 'warning' : 'failure'
      // 3 轮没过的按头提交各说一次：放行绑定头提交，推了新提交要另给一个放行按钮。
      await this.prNotice(`${name}|${result.kind}|${'merge' in result ? result.merge : result.kind === 'stuck' ? result.head : ''}|${'detail' in result ? result.detail : ''}${result.kind === 'broken' ? `|${result.attempt ?? 1}` : ''}`, pr, status, detail, tone,
        result.kind === 'stuck' ? result.head : undefined)
      return
    }
    const id = ticket.id as string
    if (result.kind === 'live') {
      await this.report(id, 'ready', live)
      await this.hub('POST', `/tickets/${id}/pr-closed`, { outcome: 'merged' })
      return
    }
    if (result.kind === 'returned') {
      const what = { review: '审查', check: '检查', merge: '合并', evaluation: '评估' }[result.stage]
      await this.report(id, 'progress', `${what}没过，已发回原会话修（${pr.url}）`)
      await this.say(ticket, `工单 ${id.slice(0, 8)} 的 PR ${pr.url} ${what}没过。\n\n${result.detail}\n\n`
        + `修好后提交并推送到同一个分支，再报一次做完（摘要里附上 PR 链接）：${this.command(id)} ready "<改了什么>，${pr.url}"`)
      return
    }
    if (result.kind === 'broken' && (result.attempt ?? 1) < MAX_PUBLISHES) {
      await this.report(id, 'waiting', `PR 已合并，${result.stage === 'publish' ? '发布' : '核对线上版本'}没成，${REPUBLISH_MS / 60_000} 分钟后自动再试（第 ${result.attempt ?? 1} 次，最多 ${MAX_PUBLISHES} 次）：${pr.url}`)
      return
    }
    const ask = result.kind === 'stuck' ? [`${result.detail}（${pr.url}）`, `PR ${pr.url} 审查 ${MAX_ROUNDS} 轮还没通过。你去 PR 上看看；或者回一句话，我转给原会话接着改。`]
      : [`PR 已合并（${result.merge.slice(0, 7)}），${result.stage === 'publish' ? '发布' : '核对线上版本'}试了 ${MAX_PUBLISHES} 次都没成`,
        `PR ${pr.url} 已合并，但${result.stage === 'publish' ? '发布' : '核对线上版本'}试了 ${MAX_PUBLISHES} 次都没成：\n\n${result.detail}\n\n你看一眼；回一句话我转给原会话处理。`]
    await this.report(id, 'blocked', ask[0]!, ask[1]!)
  }

  // ---- 打回交给开 PR 的会话（没有工单的 PR） ----

  /**
   * 你自己开的 PR 没过：按推送记录找开它的会话，把意见交给它。返回要你动手的事（点信任、登录），写进给你的通知；没有就是空的。
   * Claude Code 的会话还在跑就等 hook：它停着时等待进程叫醒它交给它（sync.mjs 的 rewake），你先开口就随你的话带给它；它没在跑了就在 herdr 里续上它。
   * 别的 agent 直接在 herdr 里续上；找不到是谁开的，就在这条分支所在的目录新开一个 Claude Code 会话。
   */
  private async handBack(target: Target, result: Extract<Delivered, { kind: 'returned' }>): Promise<string> {
    const { pr } = target
    if (!pr.branch) return ''
    const found = pusher(pr.repo, pr.branch, this.handoff)
    const owner = found?.host === this.options.host ? found : undefined
    const route = owner?.agent === 'claude' && owner.transcript && existsSync(owner.transcript) ? 'hook' : owner && owner.agent !== 'claude' ? 'resume' : 'fresh'
    const record: ReturnRecord = { repo: pr.repo, number: pr.number, url: pr.url, title: pr.title ?? `${pr.repo}#${pr.number}`, branch: pr.branch, stage: result.stage === 'evaluation' ? 'review' : result.stage,
      ...(pr.project ? { project: pr.project } : {}),
      detail: result.detail, at: new Date(this.now()).toISOString(), route, local: target.local, ...(owner ? { owner } : {}) }
    saveReturn(record, this.handoff)
    try {
      await this.pass(record)
      return ''
    } catch (error) {
      if (error instanceof TrustNeeded) { this.asked.add(`${pr.repo}#${pr.number}|${record.at}`); return this.waitingTrust(error.pane) }
      if (error instanceof LoginNeeded) { this.asked.add(`${pr.repo}#${pr.number}|${record.at}|login`); return this.waitingLogin(record) }
      this.log(`打回的 ${pr.repo}#${pr.number} 没能交给会话，下一分钟再试：${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`)
      return ''
    }
  }
  /** 交付结果里，派活方要知道的：上线了，或最终没成（审查轮数用完、发布试满）。打回、中途失败、正常退出都不算。 */
  private outcomeOf(result: Delivered | { kind: 'live'; version?: string; deferred?: boolean; todo?: string } | { kind: 'broken'; stage: string; attempt?: number }): Outcome | undefined {
    if (result.kind === 'live') return { kind: 'live', detail: 'deferred' in result && result.deferred ? '已合并，只改了文档或项目配置，跟下一次发布一起上线'
      : `${'version' in result && result.version ? `已上线，线上版本 ${result.version.slice(0, 7)}` : '已上线'}${todoNote(result)}` }
    if (result.kind === 'stuck') return { kind: 'failed', detail: `审查 ${MAX_ROUNDS} 轮还没通过，不再自动审查` }
    if (result.kind === 'broken' && (result.attempt ?? 1) >= MAX_PUBLISHES) return { kind: 'failed', detail: `合并了，但${result.stage === 'publish' ? '发布' : '核对线上版本'}试了 ${MAX_PUBLISHES} 次都没成` }
    return undefined
  }
  /** 提交超时时卡在哪一步：开 PR 的看 PR 上交付记的状态，直接合入的看发布状态。只在超时那一下读一次 GitHub。 */
  private async stageOf(record: ShipmentRecord): Promise<string> {
    if (record.pr) {
      const pr = JSON.parse(await this.run('gh', ['pr', 'view', String(record.pr), '--repo', record.repo, '--json', 'state,statusCheckRollup'])) as
        { state: string; statusCheckRollup?: { context?: string; state?: string; description?: string }[] }
      if (pr.state === 'MERGED') return '发布或核对线上版本'
      if (pr.state === 'CLOSED') return 'PR 被关了'
      const statuses = pr.statusCheckRollup ?? []
      for (const [context, name] of [['bruma/check', '检查'], ['bruma/review', '审查'], ['bruma/merge', '合并']] as const) {
        const found = statuses.find(item => item.context === context)
        if (found?.state === 'FAILURE' || found?.state === 'ERROR') return `${name}没过（${found.description ?? ''}）`
        if (found?.state !== 'SUCCESS') return `等${name}`
      }
      return '等合并'
    }
    const status = JSON.parse(await this.run('gh', ['api', `repos/${record.repo}/commits/${record.commit}/status`])) as { statuses?: { context: string; state: string; description?: string }[] }
    const publish = status.statuses?.find(item => item.context === 'bruma/publish')
    return publish?.state === 'failure' ? `发布（${publish.description ?? '没成'}）` : '等发布'
  }

  async follow(): Promise<void> {
    for (const record of listReturns(this.handoff)) {
      if (record.told) continue
      try {
        const passed = await this.pass(record)
        if (record.route === 'hook' && passed.told) {
          await this.prNotice(`${record.repo}#${record.number}|herdr|${record.at}`, record, '打回的 PR 改在 herdr 里修', `${this.given(passed)}\n\n${record.url}`, 'warning')
        } else if (passed.route === 'hook' && !loadReturn(record.repo, record.number, this.handoff)?.told && this.now() - Date.parse(record.at) >= NUDGE_MS) {
          await this.prNotice(`${record.repo}#${record.number}|nudge|${record.at}`, record, '打回的 PR 等原会话接手',
            `原会话还开着，但 ${NUDGE_MS / 60_000} 分钟了还没接手意见；在桌面上跟它说一句，它就会接着修。\n\n${record.url}`, 'failure')
        }
      } catch (error) {
        if (error instanceof TrustNeeded) {
          // 等你点信任：只说一次，之后每分钟悄悄看一眼，你点了就把意见交进去。
          const key = `${record.repo}#${record.number}|${record.at}`
          if (!this.asked.has(key)) {
            this.asked.add(key)
            await this.prNotice(`${key}|trust`, record, '打回的 PR 等你点一下信任', `${this.waitingTrust(error.pane)}\n\n${record.url}`, 'failure')
          }
          continue
        }
        if (error instanceof LoginNeeded) {
          // 等你登录：同样只说一次，之后每分钟悄悄再看，登好了就交。
          const key = `${record.repo}#${record.number}|${record.at}|login`
          if (!this.asked.has(key)) {
            this.asked.add(key)
            await this.prNotice(key, record, '打回的 PR 等你登录 Claude Code', `${this.waitingLogin(loadReturn(record.repo, record.number, this.handoff) ?? record)}\n\n${record.url}`, 'failure')
          }
          continue
        }
        this.log(`打回的 ${record.repo}#${record.number} 没能交给会话，下一分钟再试：${error instanceof Error ? error.message : error}`)
      }
    }
  }
  /** 已经告诉过你“等你点信任”的打回（仓库#编号|打回时间），不重复说。 */
  private asked = new Set<string>()
  private waitingTrust(pane: string): string {
    return `修复会话 ${pane} 停在“是否信任这个目录”上，在 Alma 的 Herdr 里打开它选信任。`
  }
  /** 还等着 hook 的（原会话只是被桌面端暂停了），你在桌面上跟它说一句也能交到。 */
  private waitingLogin(record: ReturnRecord): string {
    return `本机的 claude 命令没登录，意见还没交；在终端跑 \`claude auth login\`${record.route === 'hook' ? '，或者在桌面上跟原会话说一句' : ''}。`
  }
  /** 同一条打回同时只交一次：打回当场和每分钟的重试会撞上，各开各的、互相往没就绪的会话里发字。 */
  private passing = new Map<string, Promise<ReturnRecord>>()
  private pass(record: ReturnRecord): Promise<ReturnRecord> {
    const key = `${record.repo}#${record.number}`
    const running = this.passing.get(key)
    if (running) return running
    const once = this.passOnce(record).finally(() => { this.passing.delete(key) })
    this.passing.set(key, once)
    return once
  }
  /** 往会话里发字之前：新开的等它就绪；原来就在的也先看一眼屏幕，停在信任确认上就按新开的办（你自己的目录会抛 TrustNeeded）。 */
  private async calm(pane: string, fresh: boolean, own: boolean): Promise<void> {
    if (fresh || TRUST.test(await this.herdr.read(pane))) await this.settleIn(pane, own)
  }
  /** 发完再看一眼会话还在不在：不在了就不算交到（下一分钟再试），免得记成已交、之后一直说“已交给会话”。 */
  private async handed(pane: string, record: ReturnRecord, text: string): Promise<void> {
    await this.tell(pane, text)
    if (!(await this.chats()).get(pane)?.agent) throw new Error(`会话 ${pane} 收到意见后就退出了`)
  }
  /** 交一次：等 hook 的、会话还在跑的先不动；其余在 herdr 里续上原会话或新开一个，发进意见，记成已交。 */
  private async passOnce(record: ReturnRecord): Promise<ReturnRecord> {
    if (record.told) return record
    // 还在跑：等它的等待进程或你的下一句话交给它。这时在 herdr 里续上，就成了两边同时跑同一个会话。
    if (record.route === 'hook' && await this.running(record.owner!.session)) return record
    // 要在 herdr 里起 Claude Code 就先看登录；在改掉交法之前看，没登录时还留着 hook，你在桌面上开口照样交得到。
    if (record.route !== 'resume' || record.owner!.agent === 'claude') await this.signedIn()
    if (record.route === 'hook') {
      // 先改掉交法再续：续上的会话一开始也会触发 hook，不能让它再交一遍。
      record = { ...record, route: 'resume' }
      saveReturn(record, this.handoff)
    }
    if (record.route === 'resume') {
      const owner = record.owner!
      const cwd = this.startOf(owner)
      const { pane, reused } = await resume(this.herdr, { agent: owner.agent, session: owner.session, host: owner.host, cwd, root: await this.folderOf(cwd) },
        { host: this.options.host, exists: existsSync })
      await this.calm(pane, !reused, false)
      await this.handed(pane, record, handoffText(record))
      this.log(`打回的 ${record.repo}#${record.number} 已在 herdr 里续上原会话（${owner.agent} ${owner.session}）交给它：${pane}`)
      return markTold({ ...record, pane }, 'herdr', new Date(this.now()).toISOString(), this.handoff)
    }
    const where = await this.checkoutOf(record)
    const key = `${record.repo}#${record.number}`
    const live = await this.chats()
    const kept = (await this.herdr.labelled(RETURN_LABEL, key)).find(pane => live.get(pane)?.agent)
    const pane = kept ?? await this.herdr.open({ cwd: where, agent: 'claude', folder: record.local ?? where, labels: { [RETURN_LABEL]: key } })
    // 先记下修的目录：停在信任确认上时，告诉你的话里要说会话开在哪。
    record = { ...record, where }
    saveReturn(record, this.handoff)
    await this.calm(pane, !kept, where.startsWith(this.options.workRoot))
    await this.handed(pane, record, handoffText(record, where))
    this.log(`打回的 ${key} 找不到原会话，已在 ${where} 新开会话交给它：${pane}`)
    return markTold({ ...record, pane }, 'herdr', new Date(this.now()).toISOString(), this.handoff)
  }
  /** 续接要在会话开始的目录里（会话记录按它存）；记录里第一条带目录的就是。读不到就用推送时的目录。 */
  private startOf(owner: NonNullable<ReturnRecord['owner']>): string {
    try {
      for (const line of readFileSync(owner.transcript!, 'utf8').split('\n', 50)) {
        const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd
        if (typeof cwd === 'string' && cwd.startsWith('/')) return cwd
      }
    } catch {}
    return owner.cwd
  }
  /** 这条分支在本机哪个目录检出着（主仓库或 worktree）；哪儿都没有就在工作目录下给它开一个 worktree，链上只留本机的 CLAUDE.md、ROADMAP。 */
  private async checkoutOf(record: ReturnRecord): Promise<string> {
    const local = record.local!
    const listed = await this.run('git', ['-C', local, 'worktree', 'list', '--porcelain'])
    for (const block of listed.split('\n\n')) {
      const lines = block.split('\n')
      if (lines.includes(`branch refs/heads/${record.branch}`)) return lines.find(line => line.startsWith('worktree '))!.slice('worktree '.length)
    }
    const directory = join(this.options.workRoot, `pr-${record.repo.split('/')[1]}-${record.number}`)
    if (!existsSync(directory)) {
      await this.run('git', ['-C', local, 'fetch', 'origin', record.branch]).catch(error => { this.log(`拉取 ${record.branch} 失败，用本地的：${error instanceof Error ? error.message : error}`) })
      const exists = await this.run('git', ['-C', local, 'rev-parse', '--verify', '--quiet', `refs/heads/${record.branch}`]).then(() => true, () => false)
      mkdirSync(this.options.workRoot, { recursive: true })
      await this.run('git', ['-C', local, 'worktree', 'add', ...(exists ? [directory, record.branch] : ['-b', record.branch, directory, `origin/${record.branch}`])])
    }
    await linkLocalDocs(args => this.run('git', args), local, directory)
    return directory
  }
  /**
   * 这个 Claude Code 会话还在不在本机跑：`claude agents --json` 列出正在跑的会话，桌面端暂停了的、关了的不在里面。
   * 查不了按还在跑算：宁可多等、提醒你，也不在 herdr 里另起一个同时跑。
   */
  private async running(session: string): Promise<boolean> {
    try {
      return (JSON.parse(await this.run('claude', ['agents', '--json'])) as { sessionId?: unknown }[]).some(item => item?.sessionId === session)
    } catch (error) {
      this.log(`查不了 Claude Code 会话在不在跑，先不在 herdr 里续上：${error instanceof Error ? error.message : error}`)
      return true
    }
  }
  /** 本机的 claude 命令登录着才往下走。没登录时它退出码非零；查不了也按没登录办：反正 herdr 里也起不来。 */
  private async signedIn(): Promise<void> {
    const status = await this.run('claude', ['auth', 'status']).then(out => JSON.parse(out) as { loggedIn?: unknown }).catch(() => undefined)
    if (status?.loggedIn !== true) throw new LoginNeeded()
  }
  /** 给你的通知里说一句交给了谁。 */
  private given(record: ReturnRecord): string {
    const owner = record.owner
    if (!record.told && record.route === 'hook') return '已交给原会话，等它接手。'
    if (record.told?.via === 'hook' || record.told?.via === 'rewake') return '已交给原会话。'
    if (owner && record.route === 'resume') return `原会话已在 herdr 里续上来修${owner.agent === 'claude' ? '，回桌面接着聊之前先看一眼它修到哪了' : ''}。`
    if (record.where && record.told) return `已在 herdr 新开会话修${record.pane ? `（${record.pane}）` : ''}。`
    return ''
  }
  /**
   * 提醒前核对：说“已交给会话在修”之前，先看当初收下意见的那个会话（record.pane）还在不在；新开的和续上的原会话都看。
   * 不在了（退出了、herdr 重启过）或者老记录没记编号核对不了，就如实说，把这条打回改回没交，再交一次：
   * 新开的重新开（同一个 PR 还有别的修复会话活着就交给它），续上的重新续上。
   */
  private async recheck(record: ReturnRecord): Promise<string> {
    if (record.told?.via !== 'herdr') return this.given(record)
    const live = await this.chats()
    // 只认记下的那个会话。老记录没记会话编号，核对不了就不照旧说，按没交到办：再交一次（会话其实还在的话只是多收一遍意见，之后就有编号可核对了）。
    if (record.pane && live.get(record.pane)?.agent) return this.given(record)
    const { told: _told, pane: lost, ...again } = record
    saveReturn(again, this.handoff)
    const gone = `上次的修复会话${lost ? '不在了' : '核对不了还在不在'}`
    try {
      const passed = await this.pass(again)
      return `${gone}，已重新交给会话 ${passed.pane}。`
    } catch (error) {
      const now = loadReturn(record.repo, record.number, this.handoff) ?? again
      if (error instanceof TrustNeeded) { this.asked.add(`${record.repo}#${record.number}|${record.at}`); return `${gone}，重新开了一个：${this.waitingTrust(error.pane)}` }
      if (error instanceof LoginNeeded) { this.asked.add(`${record.repo}#${record.number}|${record.at}|login`); return `${gone}，${this.waitingLogin(now)}` }
      this.log(`打回的 ${record.repo}#${record.number} 重新交给会话没成，下一分钟再试：${error instanceof Error ? error.message : error}`)
      return `${gone}，重新交没成，下一分钟自动再试。`
    }
  }
  /**
   * 打回后头提交一直没变：过了 3 小时经 Alma 提醒你，之后每天一次。工单的 PR 由工单盯着，不在这里提醒。
   * 3 轮没过、交给你了的，提醒的是等你放行、带放行按钮：头一张卡片可能没到你手上（飞书没发成改发了文字版）。
   */
  private async remind(pr: PullRequest, head: string, failed: { at: string; stuck: boolean }): Promise<void> {
    if (/^bruma\/[0-9a-f]{8}$/.test(pr.branch ?? '')) return
    const since = this.now() - Date.parse(failed.at)
    if (!(since >= REMIND_MS)) return
    const key = `${pr.repo}#${pr.number}|stale|${head}|${new Date(this.now()).toISOString().slice(0, 10)}`
    if (this.reminded.has(key)) return
    if (failed.stuck) {
      await this.prNotice(key, pr, `PR 审查 ${MAX_ROUNDS} 轮没通过，${Math.floor(since / 3600_000)} 小时了还在等你放行`, pr.url, 'failure', head)
      this.reminded.add(key)
      return
    }
    const record = loadReturn(pr.repo, pr.number, this.handoff)
    const given = record ? await this.recheck(record) : ''
    await this.prNotice(key, pr, `打回的 PR ${Math.floor(since / 3600_000)} 小时还没人改`, `${given ? `${given}\n\n` : ''}${pr.url}`, 'failure')
    this.reminded.add(key)
  }
  /** 从别人的分叉开的 PR：交付不碰，留给你自己处理；日志里记一笔，同一个只记一次。 */
  private stranger(name: string): void {
    if (this.foreign.has(name)) return
    this.foreign.add(name)
    this.log(`${name} 是从别人的分叉开的 PR，交付不碰，留给你自己处理`)
  }
  /** 已经不开着的 PR（合并了、你关掉了）：丢掉它的打回交接，收掉为它新开的会话。续上的原会话是你自己的，不收。 */
  private async forget(repo: string, open: { number: number }[], local: string): Promise<void> {
    const refs = await this.run('git', ['-C', local, 'for-each-ref', '--format=%(refname)', 'refs/bruma/pr/']).then(output => output.trim().split(String.fromCharCode(10)).filter(Boolean), () => [])
    for (const ref of refs) {
      const number = Number(ref.slice('refs/bruma/pr/'.length))
      if (!Number.isInteger(number) || number < 1 || open.some(pull => pull.number === number)) continue
      const pullPath = 'repos/' + repo + '/pulls/' + number
      const pull = await this.run('gh', ['api', pullPath]).then(JSON.parse, () => undefined)
      if (pull && (pull.state === 'closed' || pull.merged)) {
        await this.run('git', ['-C', local, 'update-ref', '-d', ref]).catch(() => {})
        await this.run('gh', ['api', '-X', 'DELETE', 'repos/' + repo + '/git/refs/bruma/eval/' + number]).catch(() => {})
      }
    }
    for (const record of listReturns(this.handoff)) {
      if (record.repo.toLowerCase() !== repo.toLowerCase() || open.some(pull => pull.number === record.number)) continue
      dropReturn(record.repo, record.number, this.handoff)
      for (const pane of await this.herdr.labelled(RETURN_LABEL, `${record.repo}#${record.number}`)) await this.herdr.close(pane)
    }
  }

  /** 一件一件做，免得同一条活领两次。出错只记下，不影响后面的。 */
  private enqueue(step: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(step).catch(error => { this.log(`出错：${error instanceof Error ? error.message : error}`) })
    return this.queue
  }
  /** 等排着的事都做完（做的过程中又排进来的也等）。测试里用它等执行方处理完一件事，不靠固定等多少毫秒。 */
  async idle(): Promise<void> {
    for (let seen; seen !== this.queue;) { seen = this.queue; await seen }
  }
  handle(announcement: Announcement): Promise<void> {
    // 通知由中台自己发（hub.yml 的 notify），执行方不取；中台没有发送方时还会喊这一声，不理它。
    if (announcement.type === 'notify') return Promise.resolve()
    if (announcement.type === 'job') return this.enqueue(() => this.take())
    if (announcement.type === 'inputs') return this.enqueue(() => this.deliver(announcement.ticketId))
    // 交付要很久（审查、InstaBox 上的检查），不占着排队，自己另跑。
    if (announcement.type === 'deliver') return this.ship(announcement.ticketId)
    return this.enqueue(() => this.halt(announcement.ticketId, announcement.reason, announcement.assignmentId))
  }

  /** 挂着听广播，断了就重连；定时检查停下没回报的会话。返回停止的方法。 */
  start(): () => Promise<void> {
    const abort = new AbortController()
    const timer = setInterval(() => {
      void this.enqueue(() => this.check()); void this.enqueue(() => this.tidy()); void this.enqueue(() => this.follow())
      void this.enqueue(() => this.dispatch.tidy()); void this.enqueue(() => this.dispatch.sweep()); void this.enqueue(() => this.watchAlma()); void this.enqueue(() => this.auditAlma())
    }, this.options.checkMs ?? 60_000)
    const scanner = setInterval(() => { void this.scan().catch(error => { this.log(`查 GitHub 出错：${error instanceof Error ? error.message : error}`) }) }, this.options.scanMs ?? 90_000)
    const listening = (async () => {
      while (!abort.signal.aborted) {
        try {
          const query = new URLSearchParams({ worker: this.options.worker, host: this.options.host, ...(this.options.version ? { version: this.options.version } : {}) })
          const response = await this.send(`${this.hubUrl}/events?${query}`, { signal: abort.signal })
          if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
          this.log('已连上中台')
          this.reported = undefined
          void this.discover().catch(error => { this.log(`报项目给中台出错：${error instanceof Error ? error.message : error}`) })
          const decoder = new TextDecoder()
          let buffer = ''
          for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
            buffer += decoder.decode(chunk, { stream: true })
            for (let at = buffer.indexOf('\n\n'); at !== -1; at = buffer.indexOf('\n\n')) {
              const frame = buffer.slice(0, at); buffer = buffer.slice(at + 2)
              if (frame.startsWith('data: ')) void this.handle(JSON.parse(frame.slice(6)) as Announcement)
            }
          }
          this.log('和中台的连接断了，稍后重连')
        } catch (error) {
          if (!abort.signal.aborted) this.log(`连不上中台：${error instanceof Error ? (error.cause as { code?: string } | undefined)?.code ?? error.message : error}`)
        }
        if (!abort.signal.aborted) await new Promise(resolve => setTimeout(resolve, this.options.retryMs ?? 3_000))
      }
    })()
    return async () => { abort.abort(); clearInterval(timer); clearInterval(scanner); await listening; await this.queue }
  }
}
