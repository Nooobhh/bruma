/**
 * 收件服务：中台对外收事件的那一头，和中台分开部署（中台那台不对外开门，也可能连不上 Telegram）。
 * 各来源把事件推给它（POST /in/<来源>），它先存一份，再交给本机的 apprise 发通知；中台带自己的令牌来拉（GET /events）。
 * 中台自己的通知也经它交给 apprise（POST /notify），这些不存：中台的发件箱就是记录，没发出去由中台重发。
 * 只用 Node 自带模块：收件服务那台不装依赖。
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { DatabaseSync } from 'node:sqlite'

/** apprise 认的三项。 */
export interface Notice { title: string; body: string; type: 'failure' | 'warning' | 'success' | 'info' }
type Event = Record<string, unknown>

const STATUS: Record<string, string> = { firing: '告警', resolved: '恢复', heartbeat: '心跳', test: '测试' }
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' })
/**
 * 一条事件要说给人听的话；没有标题或状态的只存不说。告警的样式只在这里定：来源只报内容（标题、正文、级别、状态、时间），
 * 前缀、时间、颜色（`type`）都在这里加。飞书上 `title` 是卡片标题栏，`type` 定标题栏颜色。
 */
export function noticeOf(event: Event): Notice | undefined {
  const { title, body, status, level, at } = event
  if (typeof title !== 'string' || !title || typeof status !== 'string') return undefined
  const time = typeof at === 'string' && Number.isFinite(Date.parse(at)) ? `\n${clock.format(new Date(at))}` : ''
  return { title: `【${STATUS[status] ?? status} ${typeof level === 'string' ? level : ''}】${title}`, body: `${typeof body === 'string' ? body : ''}${time}`,
    type: status === 'firing' ? (level === 'P0' || level === 'P1' ? 'failure' : 'warning') : status === 'resolved' ? 'success' : 'info' }
}

/** 多留一段再给：按收到的时间给事件，而对方报来的是事件自己的时间，两台机器的钟、补发来的旧事件都靠这段余量兜住；对方按内容去重。 */
const MARGIN_MS = 10 * 60_000
const KEEP_MS = 30 * 24 * 3600_000
const BATCH = 1000

export class Inbox {
  private readonly db: DatabaseSync
  private readonly now: () => number
  /** `path` 传 ':memory:' 时不落盘，只用于测试。 */
  constructor(path: string, now: () => number = Date.now) {
    this.db = new DatabaseSync(path)
    this.now = now
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS event (id TEXT PRIMARY KEY, source TEXT NOT NULL, received_at TEXT NOT NULL, told INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS event_received ON event (received_at);`)
  }
  close(): void { this.db.close() }

  /** 存下一条事件，返回它的编号和说没说过；同一条再推来（来源重发）不存第二份。顺手清掉 30 天前的。 */
  save(source: string, event: Event): { id: string; told: boolean } {
    const body = JSON.stringify(event), id = createHash('sha256').update(`${source}\n${body}`).digest('hex').slice(0, 32)
    const at = new Date(this.now())
    this.db.prepare('DELETE FROM event WHERE received_at < ?').run(new Date(at.getTime() - KEEP_MS).toISOString())
    this.db.prepare('INSERT OR IGNORE INTO event (id, source, received_at, body) VALUES (?, ?, ?, ?)').run(id, source, at.toISOString(), body)
    return { id, told: (this.db.prepare('SELECT told FROM event WHERE id = ?').get(id) as { told: number }).told === 1 }
  }
  markTold(id: string): void { this.db.prepare('UPDATE event SET told = 1 WHERE id = ?').run(id) }
  /** `since` 之后收到的事件（往前多给一段余量），旧的在前，一次最多一批；每条带上它的来源。 */
  since(since?: string): Event[] {
    const from = since && Number.isFinite(Date.parse(since)) ? new Date(Date.parse(since) - MARGIN_MS).toISOString() : ''
    const rows = this.db.prepare('SELECT source, body FROM event WHERE received_at >= ? ORDER BY received_at, rowid LIMIT ?').all(from, BATCH) as { source: string; body: string }[]
    return rows.map(row => ({ ...JSON.parse(row.body) as Event, source: row.source }))
  }
}

export interface InboxOptions {
  inbox: Inbox
  port: number
  /** 来源推事件用的令牌；中台用的令牌（拉事件、发通知）。 */
  writeToken: string
  readToken: string
  /** 把一条告警通知交给 apprise，返回有没有发出去。 */
  tell: (notice: Notice) => Promise<boolean>
  /** 把中台的一条通知交给 apprise（另一份配置）；不给就没有 /notify。 */
  notify?: (notice: Notice) => Promise<boolean>
  /** 线上版本，/health 每次现读：收件服务的代码没变时发布只换 VERSION、不重启（scripts/deploy.sh）。 */
  version?: () => string | undefined
}
export interface RunningInbox { port: number; close(): Promise<void> }

const MAX_BODY = 64 * 1024
const bearer = (request: IncomingMessage, token: string): boolean => {
  const given = Buffer.from(request.headers.authorization ?? ''), wanted = Buffer.from(`Bearer ${token}`)
  return given.length === wanted.length && timingSafeEqual(given, wanted)
}

export function startInbox(options: InboxOptions): Promise<RunningInbox> {
  const { inbox } = options
  const reply = (response: ServerResponse, status: number, body: unknown) => { response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)) }
  /** 读请求里的 JSON 对象；太大、不是对象的当场回绝，返回 undefined。 */
  async function body(request: IncomingMessage, response: ServerResponse): Promise<Event | undefined> {
    let raw = ''
    for await (const chunk of request) {
      raw += chunk
      if (raw.length > MAX_BODY) { reply(response, 413, { error: '事件太大' }); return undefined }
    }
    let event: unknown
    try { event = JSON.parse(raw) } catch { event = undefined }
    if (!event || typeof event !== 'object' || Array.isArray(event)) { reply(response, 400, { error: '事件要是一个 JSON 对象' }); return undefined }
    return event as Event
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (request.method === 'GET' && url.pathname === '/health') { const version = options.version?.(); reply(response, 200, { ok: true, ...(version ? { version } : {}) }); return }
    if (request.method === 'GET' && url.pathname === '/events') {
      if (!bearer(request, options.readToken)) { reply(response, 401, { error: '令牌不对' }); return }
      reply(response, 200, { events: inbox.since(url.searchParams.get('since') ?? undefined) })
      return
    }
    if (request.method === 'POST' && url.pathname === '/notify' && options.notify) {
      if (!bearer(request, options.readToken)) { reply(response, 401, { error: '令牌不对' }); return }
      const notice = await body(request, response)
      if (!notice) return
      const { title, body: text } = notice
      if (typeof title !== 'string' || typeof text !== 'string' || !text.trim()) { reply(response, 400, { error: '通知要有 title 和 body' }); return }
      // 发不出去回 502，中台过会儿重发。
      if (!await options.notify({ title, body: text, type: 'info' })) { reply(response, 502, { error: '通知没发出去' }); return }
      reply(response, 200, { ok: true })
      return
    }
    const source = /^\/in\/([a-z0-9-]{1,40})$/.exec(url.pathname)?.[1]
    if (request.method !== 'POST' || !source) { reply(response, 404, { error: '没有这个接口' }); return }
    if (!bearer(request, options.writeToken)) { reply(response, 401, { error: '令牌不对' }); return }
    const event = await body(request, response)
    if (!event) return
    // 先存再说：通知没发出去回 502，来源过会儿重发；重发来的不存第二份，只把没说出去的那句再说一遍。
    const saved = inbox.save(source, event)
    const notice = saved.told ? undefined : noticeOf(event)
    if (notice && !await options.tell(notice)) { reply(response, 502, { error: '事件收下了，通知没发出去' }); return }
    inbox.markTold(saved.id)
    reply(response, 200, { ok: true, id: saved.id })
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(error => { console.error(error); if (!response.headersSent) reply(response, 500, { error: '收件服务内部出错' }); else response.end() })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, '127.0.0.1', () => {
      const address = server.address()
      resolve({ port: typeof address === 'object' && address ? address.port : options.port,
        close: () => new Promise<void>(done => server.close(() => { done() })) })
    })
  })
}

/**
 * 真的 apprise：POST 它的 /notify/<配置>；有渠道没推出去它回 424，没有这份配置回 404，连不上、超时也算没发出去。
 * `format` 写 markdown 时正文按 Markdown 发（飞书发成卡片），不写按 apprise 的默认（纯文字）。
 */
export function appriseTeller(url: string, send: typeof fetch = fetch, format?: 'markdown'): (notice: Notice) => Promise<boolean> {
  return async notice => {
    try {
      return (await send(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(format ? { ...notice, format } : notice), signal: AbortSignal.timeout(20_000) })).ok
    } catch { return false }
  }
}
