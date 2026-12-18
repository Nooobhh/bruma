/**
 * SQLite 存储：事件、线程、工单、决定、发件箱各一张表，整条记录存成 JSON。个人用量，查询直接读出来在内存里筛。
 * 开发会话天天在涨，所以单独带一列最后活动时间，按时间取。
 */
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { latestAssignment } from '../core/index.ts'
import type { Decision, OutboundMessage, ReplyStatus, Repositories, Thread, Ticket, Trigger, TriggerDisposition } from '../core/index.ts'
import { approvalKey, type Approval, type ApprovalReason, type ApprovalStore, type HubOutbox, type HubStore, type PrCard, type PrCardStore, type ProjectStore } from './store.ts'
import type { Project } from './projects.ts'
import type { DevSession, LineStore, ProjectNotes } from './lines.ts'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS trigger (id TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS disposition (id TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS thread (id TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS decision (id TEXT PRIMARY KEY, thread TEXT NOT NULL, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, status TEXT NOT NULL, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS dev_session (id TEXT PRIMARY KEY, last_at TEXT NOT NULL, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS dev_notes (id TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS dev_received (host TEXT PRIMARY KEY, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS dev_cursor (consumer TEXT PRIMARY KEY, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS reported_projects (host TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pr_card (id TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS approval (id TEXT PRIMARY KEY, value TEXT NOT NULL);
`
type Table = 'trigger' | 'disposition' | 'thread' | 'ticket' | 'dev_notes' | 'pr_card' | 'approval'

export class SqliteStore implements HubStore {
  private readonly db: DatabaseSync
  private depth = 0

  /** `path` 传 ':memory:' 时不落盘，只用于测试。 */
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; ${SCHEMA}`)
  }
  close(): void { this.db.close() }

  private get<T>(table: Table | 'decision' | 'dev_session', id: string): T | undefined {
    const row = this.db.prepare(`SELECT value FROM ${table} WHERE id = ?`).get(id) as { value: string } | undefined
    return row ? JSON.parse(row.value) as T : undefined
  }
  private put(table: Table, id: string, value: unknown): void {
    // 改写不换行号，所以按行号排序就是按第一次写入的先后排序。
    this.db.prepare(`INSERT INTO ${table} (id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value`).run(id, JSON.stringify(value))
  }
  private all<T>(table: Table, order: 'ASC' | 'DESC' = 'ASC'): T[] {
    return (this.db.prepare(`SELECT value FROM ${table} ORDER BY rowid ${order}`).all() as { value: string }[]).map(row => JSON.parse(row.value) as T)
  }

  readonly repo: Repositories = {
    /** 嵌套调用用保存点，出错只回滚到自己这一层。 */
    atomic: <T>(work: () => T): T => {
      const name = `hub_${this.depth++}`
      this.db.exec(`SAVEPOINT ${name}`)
      try { const result = work(); this.db.exec(`RELEASE ${name}`); return result }
      catch (error) { this.db.exec(`ROLLBACK TO ${name}`); this.db.exec(`RELEASE ${name}`); throw error }
      finally { this.depth-- }
    },
    triggers: {
      get: id => this.get<Trigger>('trigger', id),
      save: trigger => { this.put('trigger', trigger.id, trigger) },
      disposition: id => this.get<TriggerDisposition>('disposition', id),
      saveDisposition: (id, value) => { this.put('disposition', id, value) },
    },
    threads: {
      get: key => this.get<Thread>('thread', key),
      save: thread => { this.put('thread', thread.key, thread) },
      list: () => this.all<Thread>('thread'),
      active: () => this.all<Thread>('thread').filter(thread => thread.pending.length > 0 || thread.evaluating !== undefined),
    },
    tickets: {
      get: id => this.get<Ticket>('ticket', id),
      save: ticket => { this.put('ticket', ticket.id, ticket) },
      /** 新的在前，和内存存储一致。 */
      list: () => this.all<Ticket>('ticket', 'DESC'),
      open: () => this.all<Ticket>('ticket', 'DESC').filter(ticket => !ticket.ended),
      active: () => this.all<Ticket>('ticket', 'DESC').filter(ticket => ticket.undelivered.length > 0
        || ['pending', 'running'].includes(latestAssignment(ticket)?.state ?? '')),
    },
    decisions: {
      get: id => this.get<Decision>('decision', id),
      save: decision => {
        this.db.prepare('INSERT INTO decision (id, thread, value) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value')
          .run(decision.id, decision.threadKey, JSON.stringify(decision))
      },
      byThread: key => (this.db.prepare('SELECT value FROM decision WHERE thread = ? ORDER BY rowid').all(key) as { value: string }[])
        .map(row => JSON.parse(row.value) as Decision),
    },
  }

  readonly outbox: HubOutbox = {
    send: message => { this.db.prepare('INSERT OR IGNORE INTO outbox (id, status, value) VALUES (?, ?, ?)').run(message.id, 'pending', JSON.stringify(message)) },
    status: id => (this.db.prepare('SELECT status FROM outbox WHERE id = ?').get(id) as { status: ReplyStatus } | undefined)?.status,
    withdraw: id => { this.db.prepare("DELETE FROM outbox WHERE id = ? AND status = 'pending'").run(id) },
    pending: () => (this.db.prepare("SELECT value FROM outbox WHERE status = 'pending' ORDER BY rowid").all() as { value: string }[])
      .map(row => JSON.parse(row.value) as OutboundMessage),
    markSent: id => { this.db.prepare("UPDATE outbox SET status = 'sent' WHERE id = ?").run(id) },
  }

  readonly lines: LineStore = {
    session: id => this.get<DevSession>('dev_session', id),
    saveSession: session => {
      this.db.prepare('INSERT INTO dev_session (id, last_at, value) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET last_at = excluded.last_at, value = excluded.value')
        .run(session.id, session.lastAt, JSON.stringify(session))
    },
    sessions: since => (this.db.prepare('SELECT value FROM dev_session WHERE last_at >= ? ORDER BY last_at DESC').all(since ?? '') as { value: string }[])
      .map(row => JSON.parse(row.value) as DevSession),
    notes: id => this.get<ProjectNotes>('dev_notes', id),
    saveNotes: notes => { this.put('dev_notes', notes.id, notes) },
    noteList: () => this.all<ProjectNotes>('dev_notes'),
    cursor: consumer => (this.db.prepare('SELECT at FROM dev_cursor WHERE consumer = ?').get(consumer) as { at: string } | undefined)?.at,
    saveCursor: (consumer, at) => { this.db.prepare('INSERT INTO dev_cursor (consumer, at) VALUES (?, ?) ON CONFLICT(consumer) DO UPDATE SET at = excluded.at').run(consumer, at) },
    received: () => Object.fromEntries((this.db.prepare('SELECT host, at FROM dev_received').all() as { host: string; at: string }[]).map(row => [row.host, row.at])),
    markReceived: (host, at) => { this.db.prepare('INSERT INTO dev_received (host, at) VALUES (?, ?) ON CONFLICT(host) DO UPDATE SET at = excluded.at').run(host, at) },
  }

  readonly projects: ProjectStore = {
    reported: () => Object.fromEntries((this.db.prepare('SELECT host, value FROM reported_projects ORDER BY host').all() as { host: string; value: string }[])
      .map(row => [row.host, JSON.parse(row.value) as Project[]])),
    replace: (host, projects) => {
      this.db.prepare('INSERT INTO reported_projects (host, value) VALUES (?, ?) ON CONFLICT(host) DO UPDATE SET value = excluded.value').run(host, JSON.stringify(projects))
    },
  }

  readonly prCards: PrCardStore = { get: pr => this.get<PrCard>('pr_card', pr), save: (pr, card) => { this.put('pr_card', pr, card) } }
  readonly approvals: ApprovalStore = {
    list: options => this.all<Approval>('approval').filter(item => options?.includeConsumed || !item.consumedAt),
    save: approval => { this.put('approval', approvalKey(approval), approval) },
    consume: (pr, head, reason, testId) => {
      const approval = this.all<Approval>('approval').find(item => item.pr === pr && item.head === head && (item.reason ?? 'review-limit') === reason && (item.testId ?? '') === (testId ?? ''))
      if (approval) {
        this.put('approval', approvalKey(approval), { ...approval, consumedAt: new Date().toISOString() })
        if ((approval.reason ?? 'review-limit') === 'review-limit' && !approval.decision) this.db.prepare('DELETE FROM approval WHERE id = ? AND id <> ?').run(pr, approvalKey(approval))
      }
    },
    remove: pr => { this.db.prepare('DELETE FROM approval WHERE id = ?').run(pr); this.db.prepare('DELETE FROM approval WHERE id LIKE ?').run(`${pr}|%`) },
    counterexamples: () => this.all<Approval>('approval').filter(item => item.reason === 'evaluator-dispute' && item.decision === 'counterexample'),
  }
}
