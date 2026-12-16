/**
 * 盯 Alma 的升级，分两档。第一档是接口检查：bruma 用到的 Alma 本机接口都没有文档，Alma 一天能发两三个版本，改了格式不会告诉谁，
 * 有几处读不懂时还会悄悄当成“没有”（统筹的登记当没有子会话、休眠当没睡着）。所以 Alma 每换一个版本，执行方把这些接口只读地调一遍，
 * 看回的东西还认不认得：都认得只记一笔；认不得的由执行方通知你，并递一条需求给中台开单修（见 mac.ts 的 watchAlma）。
 * 只查读的接口：写的（叫醒、归档对话、建定时任务）调一下就有副作用，留给每周的审计。
 * 新调 Alma 的一个接口，要在这里加检查，或者写进 `WRITES` 说明为什么不查；测试会扫源码核对。
 * 第二档是审计：Alma 换过版本、且距上次审计满 7 天，递一张调研的需求给中台，对照 bruma 的依赖读新版的说明和代码（`auditRequest`）。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { almaSleep } from './sleep.ts'
import { LEADS, almaWorkspace } from '../hooks/guard.mjs'

/** 一项检查：`paths` 是它查到的 Alma 接口（源码里怎么写的，`${` 之前那段），`check` 认不得时抛错。 */
export interface Probe { name: string; paths: string[]; check(): Promise<void> }
export interface Failure { name: string; why: string }

/** 只写不读、不在这里查的接口，和为什么。 */
export const WRITES: Readonly<Record<string, string>> = {
  '/api/herdr/archive': '归档统筹子会话在侧栏的对话（lead.ts），调一下对话就关了',
  '/api/herdr/wake': '叫醒会话，调一下就起一个 agent',
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function almaProbes(base: string, send: typeof fetch = fetch, leads: string = LEADS): Probe[] {
  const root = base.replace(/\/+$/, '')
  const get = async (path: string): Promise<any> => {
    const response = await send(root + path, { signal: AbortSignal.timeout(5_000) })
    const data = await response.json().catch(() => undefined)
    if (!response.ok || data === undefined) throw new Error(`HTTP ${response.status}`)
    return data
  }
  const unreadable = (what: string) => new Error(`${what}读不懂（接口可能变了）`)
  return [
    {
      // guard.mjs 的 leadRegistry 读不懂就当没有统筹：拦截、认派活方、子会话收尾都会悄悄不做，读错了统筹模式开没开，拦截会拦错。不是接口，是 Alma 的文件；还没用过统筹的没有这个文件。
      name: '统筹的登记', paths: [],
      async check() {
        if (!existsSync(leads)) return
        const store = JSON.parse(readFileSync(leads, 'utf8'))
        if (store?.version !== 2 || !store.leads || typeof store.leads !== 'object') throw unreadable('统筹的登记（leads.json）')
        for (const lead of Object.values(store.leads) as any[]) {
          if (typeof lead?.ref !== 'string' || typeof lead.active !== 'boolean' || !Array.isArray(lead.children)) throw unreadable('统筹的登记（leads.json）')
          for (const child of lead.children) {
            if (typeof child?.ref !== 'string' || typeof child.archived !== 'boolean' || typeof child.createdAt !== 'number') throw unreadable('统筹的登记（leads.json）')
          }
        }
      },
    },
    {
      // mac.ts 的 visible 靠它核对中台开的会话手机上看不看得到；读不懂时那边只记日志，不出声。
      name: 'herdr 会话列表', paths: ['/api/herdr/workspaces'],
      async check() {
        const { workspaces } = await get('/api/herdr/workspaces')
        if (!Array.isArray(workspaces) || !workspaces.every(space => Array.isArray(space?.chats) && space.chats.every((chat: any) => typeof chat?.pane_id === 'string'))) {
          throw unreadable('会话列表')
        }
      },
    },
    { name: '会话休眠', paths: ['/api/herdr/sleeping'], async check() { await almaSleep(root, send).asleep() } },
    {
      // alma-channel.ts 发通知：看有没有建过、跑完没有，往哪个主对话说。
      name: '通知用的定时任务和主对话', paths: ['/api/cron/jobs', '/api/cron/jobs/', '/api/personal'],
      async check() {
        const jobs = await get('/api/cron/jobs')
        if (!Array.isArray(jobs) || !jobs.every(job => typeof job?.id === 'string' && typeof job.name === 'string')) throw unreadable('定时任务列表')
        if (jobs.length && !Array.isArray(await get(`/api/cron/jobs/${encodeURIComponent(jobs[0].id)}/runs?limit=1`))) throw unreadable('定时任务的运行记录')
        const personal = await get('/api/personal')
        if (typeof (personal?.settings?.threadId ?? personal?.threadId) !== 'string') throw unreadable('主对话')
      },
    },
    {
      // guard.mjs 的 almaWorkspace：Alma 的项目线程跑命令时，拦截规则靠它知道在哪个目录。它查不到只当在家目录，不出声。
      name: '线程所在的项目目录', paths: ['/api/threads', '/api/workspaces/'],
      async check() {
        const threads = await get('/api/threads?limit=20')
        if (!Array.isArray(threads)) throw unreadable('线程列表')
        const thread = threads.find(item => typeof item?.workspaceId === 'string')
        if (!thread) throw new Error('最近 20 个线程都没有 workspaceId（字段可能改名了）')
        if (!await almaWorkspace(thread.id, root, send)) throw unreadable(`线程 ${thread.id} 所在的项目目录`)
      },
    },
  ]
}

/** 装着的 Alma 是哪个版本：读 /Applications/Alma.app 的 Info.plist。 */
export function installedAlma(app = '/Applications/Alma.app'): () => Promise<string> {
  return () => new Promise((resolve, reject) => {
    execFile('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(app, 'Contents', 'Info.plist')], { timeout: 5_000 }, (error, stdout) => {
      if (error || !stdout.trim()) reject(new Error(`读不到 ${app} 的版本：${error?.message ?? '是空的'}`))
      else resolve(stdout.trim())
    })
  })
}

export const ALMA_STATE = join(homedir(), '.local', 'share', 'bruma', 'alma.json')

/** 查出来的结果：换到了哪个版本、上次查过的是哪个、哪些认不得。 */
export interface Checked { version: string; previous?: string; failures: Failure[] }

/** 审计间隔：Alma 一天两三个版本，每个都审太贵，攒一周审一次。 */
export const AUDIT_MS = 7 * 24 * 3600_000
/** 要审的一段：从上次审过的版本（和时间）到现在装着的版本。 */
export interface Audit { from: { version: string; at: string }; to: string }

/**
 * 每分钟问一次：Alma 换了版本就查。Alma 没开（连不上）、读不到版本都不算查过，下一分钟再看。
 * 认不得的要连着两次才算（刚启动的 Alma 有的接口一时答不上），第一次先记着、下一分钟再查一遍。
 * 返回要报的结果，报完了调用方 `remember` 记下这个版本查过了；没有要报的返回 undefined。
 */
export function almaWatch(deps: { version: () => Promise<string>; probes: Probe[]; alive: () => Promise<boolean>; file?: string; log?: (line: string) => void }) {
  const file = deps.file ?? ALMA_STATE
  const log = deps.log ?? (() => {})
  // 一个文件记两档：第一档查过的版本（version、at、failures），第二档审过的（audit）。各写各的，不互相盖掉。
  const read = (): Record<string, any> => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} } }
  const save = (patch: Record<string, unknown>) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ ...read(), ...patch }, null, 2) + '\n')
  }
  const checked = (): string | undefined => read().version
  let suspect: string | undefined
  let blind = false
  return {
    async tick(): Promise<Checked | undefined> {
      let version: string
      try { version = await deps.version(); blind = false }
      catch (error) { if (!blind) log(`看不了 Alma 的版本，先不查它的接口：${message(error)}`); blind = true; return undefined }
      const previous = checked()
      if (version === previous || !await deps.alive()) return undefined
      const failures: Failure[] = []
      for (const probe of deps.probes) {
        try { await probe.check() } catch (error) { failures.push({ name: probe.name, why: message(error) }) }
      }
      if (failures.length && suspect !== version) {
        suspect = version
        log(`Alma ${version} 有 ${failures.length} 个接口这次没认出来，下一分钟再查一遍：${failures.map(failure => failure.name).join('、')}`)
        return undefined
      }
      suspect = undefined
      return { version, ...(previous ? { previous } : {}), failures }
    },
    remember(result: Checked): void { save({ version: result.version, at: new Date().toISOString(), failures: result.failures }) },
    /**
     * 该不该审：换过版本、且距上次审计满 7 天。头一回没有审计记录，把现在的版本记成起点，不审：一上线就来一张单没意义。
     * 读不到版本的不审（第一档已经记过一次日志）。审完调用方 `audited` 记下。
     */
    async auditDue(now: number): Promise<Audit | undefined> {
      let version: string
      try { version = await deps.version() } catch { return undefined }
      const last = read().audit as { version: string; at: string } | undefined
      if (!last) { save({ audit: { version, at: new Date(now).toISOString() } }); return undefined }
      if (last.version === version || now - Date.parse(last.at) < AUDIT_MS) return undefined
      return { from: last, to: version }
    },
    audited(audit: Audit, now: number): void { save({ audit: { version: audit.to, at: new Date(now).toISOString() } }) },
  }
}

/** Alma 开着没有：接口答得上话就算，不管答的是什么。 */
export const almaAlive = (base: string, send: typeof fetch = fetch) => async (): Promise<boolean> =>
  send(base.replace(/\/+$/, '') + '/api/health', { signal: AbortSignal.timeout(3_000) }).then(() => true, () => false)

/**
 * 审计要递给中台的需求：一轮调研，不改代码。编号带版本，同一段只递一次。
 * 更新说明 Alma 自己缓存了一份（它的更新程序从公开仓库 yetone/alma-releases 拉最近的发布），不够再去那个仓库翻。
 */
export function auditRequest(audit: Audit): { id: string; title: string; text: string } {
  return { id: `alma-audit-${audit.to}`, title: `Alma 升级审计：${audit.from.version} → ${audit.to}`, text: [
    `执行方定时审计（Alma 换过版本、满 7 天才有一次）：Alma 从 ${audit.from.version}（${audit.from.at.slice(0, 10)} 审过）升到了 ${audit.to}。`
      + '在 bruma 项目里，对照 bruma 依赖 Alma 的地方，看这些版本有没有改到、有没有能用上的新能力。这是一轮调研：不改代码、不开 PR。',
    [
      '逐项看：',
      '- 本机接口：mac/executor/alma-watch.ts 检查的读接口（每次换版本第一档已经查过格式，这里看行为变没变），和 WRITES 里不查的写接口（叫醒会话、归档对话）的参数和返回',
      '- 统筹：Alma 的统筹登记 leads.json（mac/hooks/guard.mjs 的 leadRegistry）、`alma lead archive` 标做完的含义、统筹模式开关记在哪、统筹模式的拦截（lead-gate）放不放行 bruma 用到的命令',
      '- alma 命令行：发通知用的 alma cron add、remove（server/hub/alma-channel.ts，中台 notify: alma 时用），拦截规则认的 alma board、alma lead、alma herdr 这些命令和参数（mac/hooks/guard.mjs）',
      '- Alma 管 herdr 会话的做法：休眠和叫醒、收会话、跟进、按 herdr.space 标签认工作区（项目 CLAUDE.md “执行方与 Bruma.app”一节记着现在的认识）',
      '- Alma 的 hook（~/.config/alma/hooks.json）',
      '- 新能力：能让 bruma 少做事的，或者会绕过 bruma 流程的（比如在 Alma 里直接合并 PR）',
    ].join('\n'),
    [
      '资料：',
      `- 更新说明：~/Library/Caches/alma-native-updater/release-notes.json（Alma 缓存的最近几十条，桌面版的 tag 是 v 加版本号，android- 开头的是安卓版）；不够往前的用 gh api 'repos/yetone/alma-releases/releases?per_page=100' 翻`,
      '- Alma 的代码：/Applications/Alma.app/Contents/Resources/alma-server（lib/server.mjs 是压缩过的，按接口路径、命令名搜）',
    ].join('\n'),
    `交付：报告写进 bruma 主检出（git worktree list 的第一个目录）的 docs/specs/alma-audit-${audit.to}.md，不进 git。每一项写“没变”“变了要跟着改（改哪、怎么改）”或“新能力（建议用不用）”，附依据（更新说明的版本号、代码里的位置）。`
      + '回报 ready，摘要一句话：几项要跟着改、几项新能力、报告在哪。',
  ].join('\n\n') }
}
