#!/usr/bin/env node
/**
 * 开发进度同步：Claude Code、Codex 的会话开始、你说一句话、一轮结束、会话结束时各触发一次，
 * 把“哪个项目哪条分支在做什么”记给中台。不管会话是在终端、桌面版还是 herdr 里开的都一样。
 * - 只同步开发项目：项目根（默认 ~/Project）下、origin 在你的 GitHub 账号下的仓库；设置里排除的目录不同步（见 settings.mjs）。
 * - 对话原文不传：只传你说的话和它这一轮最后一条回复，限长，像密钥的字段遮掉。
 * - 项目的记忆文件和 ROADMAP 的“当前主线”有变化时整份带上。
 * - 先写到本机磁盘再发；中台连不上就留着，下次触发时补发。
 *
 * 由 `bruma hooks install` 复制到 ~/.local/share/bruma/sync.mjs（连同 settings.mjs）再挂上，所以只用 Node 自带的模块；改了要重装。
 * 自己出任何错都不出声、不拦：同步丢一条，也不能耽误开发。标准输出一个字都不能写（会被当成上下文塞进会话），
 * 只有一个例外：这个会话开的 PR 被交付打回、意见还没交给它时，把意见交给它（见 handBack 和 handoff.mjs）。
 * 带 `--wait` 跑的是等打回的进程（见 rewake）：Claude Code 一轮结束时在后台起，意见写到标准错误、以退出码 2 叫醒会话。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { excluded, localSettings, ownedBy, readExecutor, workerMode } from './settings.mjs'

export const DEFAULT_HUB = 'http://127.0.0.1:4517'
/** 一段话最多留多少字。 */
export const TEXT_LIMIT = 2000
/** 一个项目的记忆文件总共最多带多少字节，超了这次不带。 */
export const MEMORY_LIMIT = 1024 * 1024
const KINDS = { SessionStart: 'start', UserPromptSubmit: 'prompt', Stop: 'stop', SessionEnd: 'end' }

// ---- 哪些项目要同步 ----

const inside = (dir, root) => dir === root || dir.startsWith(root + sep)
/**
 * 仓库根目录 `root` 算不算开发项目：要在项目根 `settings.projects` 下、不在排除的目录里、origin 在 `settings.owners` 的账号下（见 settings.mjs）；
 * 算的话名字用相对项目根的路径（`group/app`），不算返回 null。
 */
export function projectOf(root, settings, origin) {
  const { projects } = settings
  if (!inside(root, projects) || root === projects || excluded(root, settings)) return null
  if (!ownedBy(origin, settings.owners)) return null
  return { name: relative(projects, root), path: root }
}

// ---- 一段话怎么留 ----

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
]
/** 写成 `token=…`、`password: …`、`Bearer …` 的：名字留着，只换值。 */
const NAMED = [
  /((?:api[_-]?key|secret|token|password|passwd)["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi,
  /(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/g,
]
/** 把像密钥的字段换成“[已遮盖]”。防的是不小心贴进对话的，不保证遮全。 */
export function mask(text) {
  let out = text
  for (const pattern of SECRETS) out = out.replace(pattern, '[已遮盖]')
  for (const pattern of NAMED) out = out.replace(pattern, (_, name) => `${name}[已遮盖]`)
  return out
}
/** 先遮再截；截掉的写明原来多长。 */
export function clip(text, limit = TEXT_LIMIT) {
  const masked = mask(text.trim())
  return masked.length <= limit ? masked : `${masked.slice(0, limit)}…（共 ${masked.length} 字）`
}

// ---- 项目自己的东西：记忆、当前主线 ----

/** ROADMAP 里“当前主线”那一段（不含标题），没有这一段返回空。 */
export function mainline(roadmap) {
  const lines = roadmap.split('\n')
  const start = lines.findIndex(line => /^##\s+当前主线\s*$/.test(line))
  if (start === -1) return ''
  const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line))
  return lines.slice(start + 1, end === -1 ? undefined : end).join('\n').trim().slice(0, 4000)
}
/** Claude Code 给每个仓库留记忆的目录：路径里字母数字以外的都换成 `-`；worktree 和主仓库共用一份。 */
export const memoryDir = (root, home = homedir()) => join(home, '.claude', 'projects', root.replace(/[^A-Za-z0-9]/g, '-'), 'memory')
/** 记忆目录里的 .md 文件，文件名到内容；目录不在返回空；总量超限返回 null（这次不带）。 */
export function memoryOf(dir) {
  if (!existsSync(dir)) return {}
  const files = {}
  let total = 0
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.md')) continue
    const content = readFileSync(join(dir, name), 'utf8')
    total += Buffer.byteLength(content)
    if (total > MEMORY_LIMIT) return null
    files[name] = content
  }
  return files
}
const digest = value => createHash('sha1').update(JSON.stringify(value)).digest('hex')

// ---- 一次触发 ----

const real = path => { try { return realpathSync(path) } catch { return path } }
function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 3000 })
  return result.status === 0 ? result.stdout.trim() : null
}
/** 目录所在仓库的主目录（worktree 也算到主仓库头上）和当前分支；不在仓库里就是目录自己、没有分支。 */
export function repoOf(cwd) {
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (!common) return { root: cwd, branch: '' }
  return { root: basename(common) === '.git' ? dirname(common) : git(cwd, ['rev-parse', '--show-toplevel']) ?? cwd,
    branch: git(cwd, ['symbolic-ref', '--short', 'HEAD']) ?? '' }
}

const paths = home => {
  const data = join(home, '.local', 'share', 'bruma')
  return { settings: localSettings(home), spool: join(data, 'sync-spool'), state: join(data, 'sync-state.json'), log: join(data, 'sync.log') }
}

/**
 * 把 agent 给的一次 hook 数据变成一条要同步的记录；不该同步的返回 null。
 * `known` 是上次带过的记忆和主线的指纹（按项目），有变化才再带，并把新指纹写回 `known`。
 */
export function build(input, { agent, host = 'mac', home = homedir(), now = () => new Date().toISOString(), known = {} }) {
  const kind = KINDS[input?.hook_event_name]
  if (!kind || typeof input.session_id !== 'string' || typeof input.cwd !== 'string') return null
  const at = paths(home)
  const cwd = real(input.cwd)
  const { root, branch } = repoOf(cwd)
  const project = projectOf(real(root), at.settings, git(root, ['remote', 'get-url', 'origin']))
  if (!project) return null
  const event = { id: randomUUID(), kind, at: now(), host, agent, session: input.session_id, project: project.name, root, cwd, branch }
  const said = kind === 'prompt' ? input.prompt : kind === 'stop' ? input.last_assistant_message : undefined
  // 后台任务完成之类的通知也是以“你说的话”的形式进来的，开头是 <task-notification> 这种带连字符的标签；那不是你说的，不留。
  if (typeof said === 'string' && said.trim() && !(kind === 'prompt' && /^\s*<[a-z]+-[a-z-]+>/.test(said))) event.text = clip(said)
  if (kind === 'start' || kind === 'stop') {
    const seen = known[project.name] ??= {}
    const memory = memoryOf(memoryDir(root, home))
    if (memory && digest(memory) !== seen.memory) { event.memory = memory; seen.memory = digest(memory) }
    const roadmap = existsSync(join(root, 'ROADMAP.md')) ? mainline(readFileSync(join(root, 'ROADMAP.md'), 'utf8')) : ''
    if (digest(roadmap) !== seen.roadmap) { event.roadmap = roadmap; seen.roadmap = digest(roadmap) }
  }
  return event
}

/**
 * 这个会话开的 PR 被打回、意见还等着交给它：返回要写到标准输出的那一段，并记成已交；没有就返回空字符串。
 * 只在接下来一定会跑一轮的地方算交到：你说话时作为上下文附上；它停着时由等待进程叫醒它交（rewake）。只给 Claude Code。
 * 会话开始（包括空闲时压缩完的 SessionStart）不交：之后没人开口就没有下一轮，意见躺在上下文里，执行方却以为交到了。
 */
export function handBack(input, agent, handoff, dir) {
  const event = input?.hook_event_name
  if (agent !== 'claude' || typeof input?.session_id !== 'string' || event !== 'UserPromptSubmit') return ''
  // 新的一轮开始了：上一轮停下时起的等待进程只管停着的时候，到此为止；这一轮做完再起一个。
  handoff.endWaiter(input.session_id, dir)
  const waiting = handoff.waitingFor(input.session_id, dir)
  if (!waiting.length) return ''
  for (const record of waiting) handoff.markTold(record, 'hook', undefined, dir)
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: `bruma 交付转来的（不是用户刚说的话）：${told(waiting, handoff)}` } })
}
const told = (records, handoff) => records.map(record => handoff.handoffText(record)).join('\n\n---\n\n')

/**
 * herdr 里的会话一轮停下（Stop）：记下它最后说的话，执行方转给派活它的会话（有的话）。不在 herdr 里、没说话的不记。
 */
export function stopRecord(input, env = process.env, at = new Date().toISOString()) {
  const text = input?.hook_event_name === 'Stop' ? input.last_assistant_message : undefined
  if (!env.HC_TERMINAL_ID || typeof text !== 'string' || !text.trim()) return null
  // 太长留后面：要定的事按约定写在最后。
  const said = text.trim()
  return { worker: env.HC_TERMINAL_ID, text: said.length > 4000 ? `…${said.slice(-4000)}` : said, at, ...(typeof input.session_id === 'string' ? { session: input.session_id } : {}) }
}

/**
 * herdr 里的会话能不能提交要记的：停下记 `stoppedAt`；收到以“提交”开头的话记 `approvedAt`（派活方转来的、用户自己敲的都一样）。
 * 只认开头：派活的任务里常写着“做完停下等『提交』”，那不是让它提交。
 * 转来的话外面带着包装，先剥掉再看开头：Alma（统筹的 `alma lead send`）、herdr 是粘贴进来的，Claude Code 包成 `<pasted_content …>`；`hc send` 包成 `<hc from="…">`。
 */
export function gatePatch(input, env = process.env, at = new Date().toISOString()) {
  if (!env.HC_TERMINAL_ID) return null
  if (input?.hook_event_name === 'Stop') return { stoppedAt: at }
  if (input?.hook_event_name === 'UserPromptSubmit' && typeof input.prompt === 'string' && input.prompt.replace(WRAPPED, '').startsWith('提交')) return { approvedAt: at }
  return null
}
const WRAPPED = /^(?:\s*<(?:pasted_content|hc)\b[^>]*>)*\s*/

/** 推过接入交付的分支后等打回等多久，每推一次重新算；hook 的超时比它多 5 分钟（hooks.mjs）。 */
export const WAIT_MS = 2 * 3600_000
/** 多久看一次有没有打回。 */
export const POLL_MS = 30_000

/**
 * 等打回：Claude Code 一轮结束时在后台起（hook 带 asyncRewake），它停着时打回到了就叫醒它接着修。
 * 只在这个会话往接入交付的分支推过、最后一次推送不到 2 小时时等。只管停下到下一次开口之间：你开口（handBack）、
 * 或者又一轮结束起了新的等待进程，记号就不是自己的了，退出。所以还算数的时候会话没在跑一轮，`claude agents` 报 busy
 * 只是挂着后台 shell，照样交：记成已交、意见交给 `write`、返回 2 叫醒它（意见进 Claude Code 的命令队列，和后台任务跑完的通知一样）。
 * 会话不在跑了（桌面端暂停了、关了）就不交，留给执行方在 herdr 里续上。返回退出码。
 * 看到打回、等满不等了，各在 `log` 记一行；没等到打回就退是常事（每轮结束都起一个），不记。
 */
export async function rewake(input, agent, handoff, dir, { state, write, log = () => {}, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), token = randomUUID() }) {
  if (agent !== 'claude' || typeof input?.session_id !== 'string') return 0
  const session = input.session_id
  const note = line => log(`等打回 ${session}：${line}`)
  const until = now() + WAIT_MS
  const due = () => Math.min(until, (handoff.lastPush(session, dir) ?? -Infinity) + WAIT_MS)
  if (now() >= due()) return 0
  handoff.claimWaiter(session, token, dir)
  try {
    while (now() < due() && handoff.waiterOf(session, dir) === token) {
      if (handoff.waitingFor(session, dir).length) {
        const status = await state(session)
        if (status === 'gone') { note(`有打回等着，会话 ${status}，不交、留给执行方`); return 0 }
        // 查状态要一两秒，这期间你可能先开口、意见已经由 handBack 交了：再看一遍。
        const waiting = handoff.waitingFor(session, dir)
        if (waiting.length) {
          for (const record of waiting) handoff.markTold(record, 'rewake', undefined, dir)
          write(`bruma 交付转来的：${told(waiting, handoff)}\n`)
          note(`有打回等着，会话 ${status}，交了、叫醒它`)
          return 2
        }
      }
      await sleep(POLL_MS)
    }
    if (handoff.waiterOf(session, dir) === token) note(`离最后一次推送满 ${WAIT_MS / 3600_000} 小时，不等了`)
    return 0
  } finally { handoff.releaseWaiter(session, token, dir) }
}

/**
 * 这个会话在不在跑、空不空（idle、busy、gone）：`claude agents --json` 列出本机正在跑的 Claude Code 会话，桌面端暂停了的、关了的不在里面。
 * busy 也包括停着但挂着后台 shell 的（会话文件里是 shell），分不出来；等打回只拿它看在不在跑，busy、idle 记进日志。查不了按还在跑算。
 */
export function sessionState(session, home, run = spawnSync) {
  for (const claude of ['claude', join(home, '.local', 'bin', 'claude')]) {
    const result = run(claude, ['agents', '--json'], { encoding: 'utf8', timeout: 30_000 })
    if (result.error?.code === 'ENOENT') continue
    try {
      const found = JSON.parse(result.stdout).find(item => item?.sessionId === session)
      return !found ? 'gone' : found.status === 'idle' ? 'idle' : 'busy'
    } catch { return 'busy' }
  }
  return 'busy'
}

/** 把落在磁盘上的记录按先后发给中台，发成一批删一批；中台连不上或不认就留着。返回发出去的条数。 */
export async function flush({ dir, hub = DEFAULT_HUB, send = fetch, batch = 50, rounds = 20, home = homedir() }) {
  let sent = 0
  for (let round = 0; round < rounds; round += 1) {
    const names = existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.json')).sort().slice(0, batch) : []
    if (!names.length) break
    const events = []
    for (const name of names) {
      try { events.push(JSON.parse(readFileSync(join(dir, name), 'utf8'))) } catch { /* 写坏的或被别的进程刚发走的，下面一并删 */ }
    }
    // 上批等待响应时可能已切模式。只清已确认的那批，下一批不再发送或删除。
    if (workerMode(readExecutor(home)) === 'standalone') break
    if (events.length) {
      const response = await send(`${hub}/sync`, { method: 'POST', body: JSON.stringify({ events }), signal: AbortSignal.timeout(5000) })
      if (!response.ok) throw new Error(`中台返回 HTTP ${response.status}`)
    }
    for (const name of names) rmSync(join(dir, name), { force: true })
    sent += events.length
  }
  return sent
}

async function main() {
  // 执行方起的审查会话、你不想记的会话：启动 agent 时设这个。
  if (process.env.BRUMA_SYNC === 'off') return
  const home = homedir()
  const at = paths(home)
  const log = line => { try { mkdirSync(dirname(at.log), { recursive: true }); appendFileSync(at.log, `${new Date().toISOString()} ${line}\n`) } catch {} }
  const local = () => workerMode(readExecutor(home)) === 'standalone'
  if (process.argv[2] === '--flush') {
    const hub = (process.env.BRUMA_URL ?? DEFAULT_HUB).replace(/\/+$/, '')
    await flush({ dir: at.spool, hub }).catch(error => { log(`没发出去，留着下次补：${error?.message ?? error}`) })
    return
  }
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const input = JSON.parse(text)
  const agent = process.argv[2] ?? 'claude'
  if (process.argv[3] === '--wait') {
    if (local()) return
    const handoff = await import('./handoff.mjs')
    // 被结束也记一行：查打回压着没交时，要分得清等待进程是被谁结束的、还是根本没在等。
    for (const signal of ['SIGTERM', 'SIGHUP']) process.once(signal, () => { log(`等打回 ${input?.session_id}：被结束（${signal}）`); process.exit(0) })
    return await rewake(input, agent, handoff, handoff.handoffDir(home), { state: session => sessionState(session, home), write: words => process.stderr.write(words), log })
      .catch(error => { log(`等打回出错：${error?.message ?? error}`); return 0 })
  }
  try {
    const handoff = await import('./handoff.mjs')
    const said = handBack(input, agent, handoff, handoff.handoffDir(home))
    if (said) process.stdout.write(said)
  } catch (error) { log(`打回意见没交出去：${error?.message ?? error}`) }
  try {
    const handoff = await import('./handoff.mjs')
    const stop = stopRecord(input)
    if (stop) handoff.noteStop(stop)
    const gate = gatePatch(input)
    if (gate) handoff.noteGate(process.env.HC_TERMINAL_ID, gate)
  } catch (error) { log(`停下的话没记上：${error?.message ?? error}`) }
  if (local()) return // 保留本机交接和提交门禁，不生成同步记录、不起发送进程。
  let known = {}
  try { known = JSON.parse(readFileSync(at.state, 'utf8')) } catch {}
  const event = build(input, { agent, host: process.env.BRUMA_HOST ?? 'mac', home, known })
  if (!event || local()) return
  mkdirSync(at.spool, { recursive: true })
  // 文件名按时间排，补发时就是先后顺序。
  writeFileSync(join(at.spool, `${Date.now()}-${event.id}.json`), JSON.stringify(event), { mode: 0o600 })
  if (event.memory || event.roadmap !== undefined) writeFileSync(at.state, JSON.stringify(known), { mode: 0o600 })
  // 发送另起一个进程，不让 agent 等网络。
  spawn(process.execPath, [fileURLToPath(import.meta.url), '--flush'], { detached: true, stdio: 'ignore' }).unref()
}

// 被直接运行时才当 hook 跑（测试里是被导入）。比真实路径：macOS 的临时目录、家目录下的软链会让同一个文件有两种写法。
const direct = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (process.argv[1] && direct()) {
  // 只有等打回的进程会返回 2（叫醒会话），其余一律 0：同步出错不能拦着会话。
  main().then(code => { process.exitCode = code === 2 ? 2 : 0 }, () => { process.exitCode = 0 })
}
