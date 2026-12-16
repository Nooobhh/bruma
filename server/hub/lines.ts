/**
 * 开发线账本：你在各个项目里的开发会话做到哪了。数据由 Mac 上 agent 的 hook 报上来（见 mac/hooks/sync.mjs），
 * 中台只记账：不研判、不派工、不通知，也不往这些会话里发话。和工单是两本账，互不影响。
 * 底下按会话存；给人看时按“项目 + 分支”归成一条条开发线。
 */

export type SyncKind = 'start' | 'prompt' | 'stop' | 'end'
/** hook 报上来的一条记录。 */
export interface SyncEvent {
  id: string
  kind: SyncKind
  at: string
  host: string
  agent: string
  session: string
  project: string
  cwd: string
  branch: string
  /** 仓库的主目录（worktree 里的会话也指向主仓库）。 */
  root?: string
  /** 你说的话（prompt）或它这一轮最后一条回复（stop）。 */
  text?: string
  /** 项目记忆的整份快照：文件名到内容；少了的文件就是删了。 */
  memory?: Record<string, string>
  /** ROADMAP 的“当前主线”一段；空字符串是没有了。 */
  roadmap?: string
}
/** 一轮：你说了什么，它最后回了什么。 */
export interface Turn { at: string; prompt?: string; reply?: string; repliedAt?: string }
export type SessionState = 'working' | 'idle' | 'ended'
export interface DevSession {
  /** `agent:会话编号`。 */
  id: string
  agent: string
  /** agent 自己的会话编号，续接时用。 */
  session: string
  host: string
  project: string
  branch: string
  cwd: string
  root?: string
  startedAt: string
  lastAt: string
  state: SessionState
  /** 只留最近几轮。 */
  turns: Turn[]
  /** 一共有过多少轮。 */
  turnCount: number
}
/** 一次记忆快照比上一次多了、改了、少了哪些文件。 */
export interface MemoryChange { at: string; added: string[]; changed: string[]; removed: string[] }
export interface ProjectNotes {
  /** `机器:项目`。 */
  id: string
  host: string
  project: string
  memory?: Record<string, string>
  memoryAt?: string
  /** 最近若干次记忆变化，汇总时用来说“哪几条变了”。 */
  changes?: MemoryChange[]
  roadmap?: string
  roadmapAt?: string
}
export interface LineStore {
  session(id: string): DevSession | undefined
  saveSession(session: DevSession): void
  /** 新的在前；`since` 之后有过动静的。 */
  sessions(since?: string): DevSession[]
  notes(id: string): ProjectNotes | undefined
  saveNotes(notes: ProjectNotes): void
  noteList(): ProjectNotes[]
  /** 某个来拉汇总的一方上次拉到什么时候。 */
  cursor(consumer: string): string | undefined
  saveCursor(consumer: string, at: string): void
  /** 每台机器最后一次报上来是什么时候。 */
  received(): Record<string, string>
  markReceived(host: string, at: string): void
}
/** 一条开发线：一个项目的一条分支。 */
export interface Line {
  project: string
  branch: string
  host: string
  state: SessionState
  lastAt: string
  /** 这条线上的会话，新的在前。 */
  sessions: DevSession[]
}

/** 每个会话留最近多少轮。 */
export const KEEP_TURNS = 20
const KEEP_CHANGES = 30
const TEXT_LIMIT = 8000
const MEMORY_FILES = 300
const MEMORY_BYTES = 2 * 1024 * 1024
const KINDS: readonly string[] = ['start', 'prompt', 'stop', 'end']

export class MemoryLineStore implements LineStore {
  private readonly all = new Map<string, DevSession>()
  private readonly noted = new Map<string, ProjectNotes>()
  private readonly hosts: Record<string, string> = {}
  private readonly cursors: Record<string, string> = {}
  session(id: string) { const found = this.all.get(id); return found ? structuredClone(found) : undefined }
  saveSession(session: DevSession) { this.all.set(session.id, structuredClone(session)) }
  sessions(since?: string) {
    return [...this.all.values()].filter(session => !since || session.lastAt >= since).sort((a, b) => b.lastAt.localeCompare(a.lastAt)).map(session => structuredClone(session))
  }
  notes(id: string) { const found = this.noted.get(id); return found ? structuredClone(found) : undefined }
  saveNotes(notes: ProjectNotes) { this.noted.set(notes.id, structuredClone(notes)) }
  noteList() { return [...this.noted.values()].map(notes => structuredClone(notes)) }
  cursor(consumer: string) { return this.cursors[consumer] }
  saveCursor(consumer: string, at: string) { this.cursors[consumer] = at }
  received() { return { ...this.hosts } }
  markReceived(host: string, at: string) { this.hosts[host] = at }
}

const text = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
/** 认一条报上来的记录；缺东西、格式不对的返回 undefined。过长的话截掉，过大的记忆不要。 */
export function parseEvent(raw: unknown): SyncEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const item = raw as Record<string, unknown>
  for (const name of ['id', 'kind', 'at', 'host', 'agent', 'session', 'project', 'cwd']) if (!text(item[name])) return undefined
  if (!KINDS.includes(item.kind as string) || Number.isNaN(Date.parse(item.at as string))) return undefined
  const event: SyncEvent = { id: item.id as string, kind: item.kind as SyncKind, at: new Date(item.at as string).toISOString(), host: item.host as string, agent: item.agent as string,
    session: item.session as string, project: item.project as string, cwd: item.cwd as string, branch: typeof item.branch === 'string' ? item.branch : '' }
  if (text(item.root)) event.root = item.root
  if (text(item.text)) event.text = item.text.slice(0, TEXT_LIMIT)
  if (typeof item.roadmap === 'string') event.roadmap = item.roadmap.slice(0, TEXT_LIMIT)
  if (item.memory && typeof item.memory === 'object' && !Array.isArray(item.memory)) {
    const files = Object.entries(item.memory as Record<string, unknown>)
    const size = files.reduce((sum, [name, content]) => sum + name.length + (typeof content === 'string' ? content.length : 0), 0)
    if (files.length <= MEMORY_FILES && size <= MEMORY_BYTES && files.every(([, content]) => typeof content === 'string')) event.memory = Object.fromEntries(files) as Record<string, string>
  }
  return event
}

export class Lines {
  private readonly store: LineStore
  private readonly now: () => string
  constructor(store: LineStore, now: () => string = () => new Date().toISOString()) { this.store = store; this.now = now }

  /** 记下报上来的一批记录。同一条重复报不会记两次；先后乱了以时间为准。 */
  apply(raw: readonly unknown[]): { accepted: number; rejected: number } {
    let accepted = 0
    for (const item of raw) {
      const event = parseEvent(item)
      if (!event) continue
      this.record(event)
      this.note(event)
      this.store.markReceived(event.host, this.now())
      accepted += 1
    }
    return { accepted, rejected: raw.length - accepted }
  }

  private record(event: SyncEvent): void {
    const id = `${event.agent}:${event.session}`
    const session = this.store.session(id) ?? { id, agent: event.agent, session: event.session, host: event.host, project: event.project, branch: event.branch, cwd: event.cwd,
      startedAt: event.at, lastAt: event.at, state: 'idle' as SessionState, turns: [], turnCount: 0 }
    // 最新的一条才说了算：在哪个分支、是不是还在做。补发时晚到的旧记录只补内容。
    const latest = event.at >= session.lastAt
    if (latest) {
      session.lastAt = event.at; session.project = event.project; session.branch = event.branch; session.cwd = event.cwd; session.host = event.host
      if (event.root) session.root = event.root
    }
    if (event.at < session.startedAt) session.startedAt = event.at
    if (event.kind === 'prompt' && !session.turns.some(turn => turn.at === event.at)) {
      session.turns.push({ at: event.at, ...(event.text ? { prompt: event.text } : {}) })
      session.turnCount += 1
    }
    if (event.kind === 'stop' && !session.turns.some(turn => turn.repliedAt === event.at)) {
      const open = session.turns.findLast(turn => !turn.repliedAt && turn.at <= event.at)
      if (open) { open.repliedAt = event.at; if (event.text) open.reply = event.text }
      else { session.turns.push({ at: event.at, repliedAt: event.at, ...(event.text ? { reply: event.text } : {}) }); session.turnCount += 1 }
    }
    session.turns.sort((a, b) => a.at.localeCompare(b.at))
    session.turns = session.turns.slice(-KEEP_TURNS)
    if (latest) session.state = event.kind === 'prompt' ? 'working' : event.kind === 'end' ? 'ended' : 'idle'
    this.store.saveSession(session)
  }

  private note(event: SyncEvent): void {
    if (event.memory === undefined && event.roadmap === undefined) return
    const id = `${event.host}:${event.project}`
    const notes = this.store.notes(id) ?? { id, host: event.host, project: event.project }
    if (event.memory !== undefined && (!notes.memoryAt || event.at >= notes.memoryAt)) {
      // 第一份快照不算“变化”：那是刚开始同步，不是你新记了什么。
      if (notes.memory) {
        const before = notes.memory
        const after = event.memory
        const change: MemoryChange = { at: event.at, added: Object.keys(after).filter(name => !(name in before)),
          changed: Object.keys(after).filter(name => name in before && before[name] !== after[name]), removed: Object.keys(before).filter(name => !(name in after)) }
        if (change.added.length + change.changed.length + change.removed.length) notes.changes = [...notes.changes ?? [], change].slice(-KEEP_CHANGES)
      }
      notes.memory = event.memory
      notes.memoryAt = event.at
    }
    if (event.roadmap !== undefined && (!notes.roadmapAt || event.at >= notes.roadmapAt)) { notes.roadmap = event.roadmap; notes.roadmapAt = event.at }
    this.store.saveNotes(notes)
  }

  /** 开发线，最近有动静的在前。线上只要有一个会话在做就算在做，否则看最近那个会话。 */
  lines(since?: string): Line[] {
    const lines = new Map<string, Line>()
    for (const session of this.store.sessions(since)) {
      const key = `${session.host}\n${session.project}\n${session.branch}`
      const line = lines.get(key)
      if (!line) lines.set(key, { project: session.project, branch: session.branch, host: session.host, state: session.state, lastAt: session.lastAt, sessions: [session] })
      else { line.sessions.push(session); if (session.state === 'working') line.state = 'working' }
    }
    return [...lines.values()]
  }

  /** 按名字找项目：写全名，或者只写最后一段且只对上一个。 */
  find(wanted: string): string | undefined {
    const names = [...new Set(this.store.sessions().map(session => session.project))]
    if (names.includes(wanted)) return wanted
    const matches = names.filter(name => name.split('/').at(-1) === wanted)
    return matches.length === 1 ? matches[0] : undefined
  }

  /** 一个项目的全部：各条开发线，加上它的记忆和当前主线。 */
  project(name: string, since?: string): { project: string; lines: Line[]; notes: ProjectNotes[] } {
    const lines = this.lines(since).filter(line => line.project === name)
    const hosts = [...new Set(this.store.sessions().filter(session => session.project === name).map(session => session.host))]
    return { project: name, lines, notes: hosts.flatMap(host => this.store.notes(`${host}:${name}`) ?? []) }
  }

  received(): Record<string, string> { return this.store.received() }

  /**
   * 给来拉的一方（Alma）拼一份增量汇总：上次拉到现在，哪些开发线有动静、哪些项目的主线和记忆变了。
   * 纯拼文字，不经模型。拉一次就把位置记到现在；`peek` 只看不记。第一次拉给最近一天的。
   */
  digest(consumer: string, peek = false): { text: string; since: string; until: string } {
    const until = this.now()
    const since = this.store.cursor(consumer) ?? new Date(Date.parse(until) - 24 * 3600_000).toISOString()
    const text = composeDigest({ since, lines: this.lines(since), notes: this.store.noteList(), received: this.store.received() })
    if (!peek) this.store.saveCursor(consumer, until)
    return { text, since, until }
  }
}

const STATE: Record<SessionState, string> = { working: '在做', idle: '停着', ended: '已结束' }
/** 汇总里最多列多少条开发线。 */
const DIGEST_LINES = 12
/** 汇总给人和模型看，时间统一写成北京时间的“月-日 时:分”。 */
export function clock(at: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(at)).map(part => [part.type, part.value]))
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}
const oneLine = (value: string, limit = 80): string => { const flat = value.replace(/\s+/g, ' ').trim(); return flat.length > limit ? `${flat.slice(0, limit)}…` : flat }

/** 把 `since` 之后的变化拼成一段文字。 */
export function composeDigest(input: { since: string; lines: Line[]; notes: ProjectNotes[]; received: Record<string, string> }): string {
  const { since, lines, notes, received } = input
  const fresh = Object.keys(received).length ? `数据截至：${Object.entries(received).map(([host, at]) => `${host} ${clock(at)}`).join('，')}` : '还没有任何机器报过开发进度'
  const out: string[] = []
  for (const line of lines.slice(0, DIGEST_LINES)) {
    const latest = line.sessions[0]!
    const turn = latest.turns.findLast(item => item.prompt) ?? latest.turns.at(-1)
    const said = [turn?.prompt ? `你：「${oneLine(turn.prompt)}」` : '', turn?.reply ? `它：「${oneLine(turn.reply)}」` : ''].filter(Boolean).join(' ')
    out.push(`- ${line.project} · ${line.branch || '（不在分支上）'}：${STATE[line.state]}（${latest.agent}${line.sessions.length > 1 ? `，${line.sessions.length} 个会话` : ''}，${clock(line.lastAt)}）${said ? `。${said}` : ''}`)
  }
  if (lines.length > DIGEST_LINES) out.push(`- 还有 ${lines.length - DIGEST_LINES} 条开发线有动静，用 bruma lines 看全部`)
  const roadmaps = notes.filter(item => item.roadmapAt && item.roadmapAt > since && item.roadmap)
  if (roadmaps.length) out.push('', '当前主线有变化：', ...roadmaps.map(item => `- ${item.project}：${oneLine(item.roadmap!.split('\n')[0]!, 120)}`))
  const memories = notes.flatMap(item => {
    const changes = (item.changes ?? []).filter(change => change.at > since)
    if (!changes.length) return []
    // 记忆索引里每个文件一行说明；找得到就用那一行，找不到用文件名。
    const index = (item.memory?.['MEMORY.md'] ?? '').split('\n')
    const label = (name: string) => oneLine(index.find(row => row.includes(`(${name})`))?.replace(/^[-*]\s*/, '') ?? name, 100)
    const touched = [...new Set(changes.flatMap(change => [...change.added, ...change.changed]))].filter(name => name !== 'MEMORY.md' && item.memory?.[name] !== undefined)
    const removed = [...new Set(changes.flatMap(change => change.removed))].filter(name => item.memory?.[name] === undefined)
    return [...touched.map(name => `- ${item.project}：${label(name)}`), ...removed.map(name => `- ${item.project}：删除了 ${name}`)]
  })
  if (memories.length) out.push('', '项目记忆有变化（内容用 bruma line <项目> --json 查）：', ...memories)
  if (!out.length) return `开发进度汇总：${clock(since)} 之后没有新的开发动静。${fresh}`
  return [`开发进度汇总（${clock(since)} 之后的变化；${fresh}）`, '', ...out, '', '细节用 bruma line <项目> 查。'].join('\n')
}
