/**
 * 上线后告诉派活方：herdr 里一个会话把活派给别的会话（统筹开子会话、往会话里发话），干活的会话 `bruma ship` 时记下了提交（shipment.ts）。
 * 交付有了结果，这里把结果发回派活的会话（`hc send`），不让它轮询：
 * - 某次提交最终没成（审查三轮不过、发布试满、PR 被关）：马上发；
 * - 提交 2 小时还没上线：发一次，说清卡在哪；
 * - 一个会话的提交都上线了、它此刻没在干活：发一条汇总。
 * 审查打回不发：意见照旧交回干活的会话。发不进去（停在选择题上）下一分钟再发，派活的会话没了就转告用户。
 * 统筹做完的子会话（统筹标了 `alma lead archive`）没在干活、没有提交在等交付，满 30 分钟归档它在 Alma 侧栏的对话。
 */
import { dispatchOf, dropLinger, dropNote, dropShipment, dropStop, listLingers, listNotes, listShipments, listStops, noteLinger, queueNote, saveShipment, shipmentOf, type ShipmentRecord } from '../hooks/handoff.mjs'
import { terminalOf, type LeadThread } from '../hooks/guard.mjs'
import type { Herdr, Pane } from './herdr.ts'
import type { Archived } from './lead.ts'

/** 交付的结果：上线了（`detail` 写版本），或最终没成（`detail` 写原因）。 */
export type Outcome = { kind: 'live'; detail: string } | { kind: 'failed'; detail: string }
/** 发不进去的消息最多留这么久，过了转告用户。 */
const NOTE_TTL_MS = 24 * 3600_000
/** 交接完的提交记录留这么久再清。 */
const KEEP_MS = 7 * 24 * 3600_000
const HEAD = '【bruma 交付】'
/** 统筹的子会话做完后再留这么久才归档：你可能还想回去看一眼屏幕。 */
const TIDY_LINGER_MS = 30 * 60_000

export interface DispatchDeps {
  herdr: Herdr
  /** 统筹派出去的子会话（guard.mjs 的 `leadThreads`）。 */
  threads: () => LeadThread[]
  /** 归档子会话在 Alma 侧栏的对话（lead.ts）。 */
  archive: (pane: string) => Promise<Archived>
  handoff?: string
  now: () => number
  log: (line: string) => void
  /** 发不到派活会话时转告用户（经中台的通知）。 */
  notice: (key: string, text: string) => Promise<void>
  /** 超时时说清卡在哪一步；只在这时读一次 GitHub。 */
  stage: (record: ShipmentRecord) => Promise<string>
}

const unitName = (worker: string) => `终端 ${worker} 里的活`
/** 还作数的提交：没成的那次之后同一个仓库又提交过，就以后来的为准。 */
const current = (records: ShipmentRecord[]) => records.filter(record => record.state !== 'failed'
  || !records.some(other => other !== record && other.repo === record.repo && Date.parse(other.at) > Date.parse(record.at)))
const line = (record: ShipmentRecord) => record.pr
  ? `- ${record.repo} PR #${record.pr}：${record.detail ?? '等交付'}${record.url ? `（${record.url}）` : ''}`
  : `- ${record.repo} 直接合入 ${record.commit?.slice(0, 7) ?? ''}：${record.detail ?? '等发布'}`
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export class Dispatch {
  private readonly deps: DispatchDeps
  constructor(deps: DispatchDeps) { this.deps = deps }

  /** 交付有了结果。`id` 是“仓库#分支”（PR）或“仓库@提交号”（直接合入）；没记过的（不是 herdr 里派的活）不管。 */
  async result(id: string, outcome: Outcome): Promise<void> {
    const record = shipmentOf(id, this.deps.handoff)
    if (!record || record.state !== 'waiting') return
    const updated: ShipmentRecord = { ...record, state: outcome.kind, detail: outcome.detail }
    saveShipment(updated, this.deps.handoff)
    if (outcome.kind === 'failed') {
      this.queue(`${id}|failed|${record.at}`, record.dispatcher, `${HEAD}你派的${unitName(record.worker)}有一次提交没能上线：\n${line(updated)}\n`
        + `要改就让干活的会话（终端 ${record.worker}）修好再提交；拿不准的问用户。`)
    }
    await this.sweep()
  }

  /** 每分钟一次：汇总全部上线的、提醒超时的、发还没发出去的消息。只读本机记录，不碰 GitHub（超时那一下除外）。 */
  async sweep(): Promise<void> {
    const ships = listShipments(this.deps.handoff)
    if (!ships.length && !listNotes(this.deps.handoff).length) return
    let panes: Map<string, Pane>
    try { panes = await this.deps.herdr.panes() } catch (error) { this.deps.log(`读不了 herdr 的会话，派活的消息下一分钟再说：${message(error)}`); return }
    if (ships.length) {
      this.complete(ships, panes)
      await this.overdue()
      this.forget()
    }
    await this.flush(panes)
  }

  /** 每分钟一次：派出去的会话停下了把它最后说的话转给派活方，统筹做完的子会话到点归档。 */
  async tidy(): Promise<void> {
    const threads = this.deps.threads()
    await this.forwardStops(threads)
    await this.archive(threads)
  }

  /**
   * 派出去的会话一轮停下了：把它最后说的话转给派活方。它要派活方回一句以“提交”开头的话才能 ship（shipment.ts 的 shipBlocked），
   * 所以要定的事都在这时定：派活方按推荐定，重要的问用户。
   * 按往这个终端派过活的登记、再看它的父终端（`hc run` 起的）找派活方，和 ship 认派活方一样；没有派活方的不转。
   * 统筹的子会话不转：Alma 已经把它最后说的话报给了统筹（lead-report）。
   */
  private async forwardStops(threads: LeadThread[]): Promise<void> {
    const led = new Set(threads.map(thread => terminalOf(thread.ref)))
    for (const stop of listStops(this.deps.handoff)) {
      let to = led.has(stop.worker) ? undefined : dispatchOf(`terminal:${stop.worker}`, this.deps.handoff)?.dispatcher
      if (!to && !led.has(stop.worker)) {
        // 问不到父终端（herdr 一时没回应）先留着下一分钟再问，留一天还问不到就不转了。
        try { to = (await this.deps.herdr.parent(`hc:${stop.worker}`))?.replace(/^hc:/, '') }
        catch { if (this.deps.now() - Date.parse(stop.at) < NOTE_TTL_MS) continue }
      }
      if (to && to !== stop.worker) {
        this.queue(`stop|${stop.worker}|${stop.at}`, to, `【bruma 派活】终端 ${stop.worker} 的会话停下了，它最后说：\n\n${stop.text}\n\n`
          + '它要你点头才能提交。有要定的事：按推荐定；重要的（删数据、停服、花钱、对外发消息、密钥权限、改对外接口）问用户。'
          + `全部确定后用 \`hc send ${stop.worker} "提交：<你的决定>"\` 回它，必须以“提交”开头，它照着改完才会 ship；还要它改别的就不带“提交”。已经提交过的等交付结果，不用去查。`)
      }
      dropStop(stop, this.deps.handoff)
    }
  }

  /**
   * 统筹做完的子会话收尾：统筹标了做完（`alma lead archive`）、没在干活、没停在选择题上、没有提交在等交付，这样满 30 分钟，
   * 归档它在 Alma 侧栏的对话（归档列表里能重开）；agent 已经退出、Alma 归档不了的关掉（会话记录还在，要接着做用 `bruma resume`）。
   * 中间又干活了、又有提交在等交付、统筹取消了做完，下次重新计时。计时记在本机文件里，执行方重装不会从头算。
   */
  private async archive(threads: LeadThread[]): Promise<void> {
    const done = threads.filter(thread => thread.archived)
    const lingers = listLingers(this.deps.handoff)
    if (!done.length && !lingers.length) return
    let panes: Map<string, Pane>
    // 连已经结束的终端：它的对话还挂在侧栏上，一样要收。
    try { panes = await this.deps.herdr.panes(true) } catch { return }
    const waiting = new Set(listShipments(this.deps.handoff).filter(record => record.state === 'waiting').map(record => record.worker))
    const ready = new Set<string>()
    for (const thread of done) {
      const worker = terminalOf(thread.ref)!
      const pane = panes.get(`hc:${worker}`)
      if (pane && pane.status !== 'working' && pane.status !== 'blocked' && !waiting.has(worker)) ready.add(pane.id)
    }
    for (const linger of lingers) if (!ready.has(linger.pane)) dropLinger(linger.pane, this.deps.handoff)
    const since = new Map(lingers.map(linger => [linger.pane, Date.parse(linger.at)]))
    const now = this.deps.now()
    for (const pane of ready) {
      const at = since.get(pane)
      if (at === undefined) { noteLinger({ pane, at: new Date(now).toISOString() }, this.deps.handoff); continue }
      if (now - at < TIDY_LINGER_MS) continue
      try {
        const how = await this.deps.archive(pane)
        if (how === 'shell') await this.deps.herdr.close(pane)
        dropLinger(pane, this.deps.handoff)
        this.deps.log(`统筹的子会话 ${pane} 做完 30 分钟了，${how === 'shell' ? '它的 agent 已经退出、Alma 归档不了，关掉了' : '已归档它在 Alma 侧栏的对话'}`)
      } catch (error) { this.deps.log(`统筹的子会话 ${pane} 没归档成，下一分钟再试：${message(error)}`) }
    }
  }

  private queue(key: string, to: string, text: string): void {
    queueNote({ key, to, text, at: new Date(this.deps.now()).toISOString() }, this.deps.handoff)
  }

  /**
   * 一个会话的提交都上线了、它没在干活：把这一批的汇总发给派活方。统筹的子会话顺带提醒统筹：做完了就标归档，bruma 到点归档它的对话。
   */
  private complete(ships: ShipmentRecord[], panes: Map<string, Pane>): void {
    const batches = new Map<string, ShipmentRecord[]>()
    for (const record of ships) if (!record.reported) batches.set(record.worker, [...batches.get(record.worker) ?? [], record])
    if (!batches.size) return
    const led = new Set(this.deps.threads().filter(thread => !thread.archived).map(thread => terminalOf(thread.ref)))
    for (const [worker, all] of batches) {
      const records = current(all)
      if (!records.length || records.some(record => record.state !== 'live') || panes.get(`hc:${worker}`)?.status === 'working') continue
      for (const record of all) saveShipment({ ...record, reported: true }, this.deps.handoff)
      this.queue(`${worker}|done|${records.map(record => record.id).sort().join(',')}`, records[0]!.dispatcher,
        `${HEAD}你派的${unitName(worker)}全部上线了：\n${records.map(line).join('\n')}\n可以接着派下一步。`
        + (led.has(worker) ? '这个子会话做完了就 `alma lead archive` 它，bruma 30 分钟后归档它的对话。' : ''))
    }
  }

  /** 提交后 2 小时还没上线：告诉派活方一次。 */
  private async overdue(): Promise<void> {
    for (const record of listShipments(this.deps.handoff)) {
      if (record.state !== 'waiting' || record.late || this.deps.now() < Date.parse(record.deadline)) continue
      const stage = await this.deps.stage(record).catch(() => '')
      saveShipment({ ...record, late: true }, this.deps.handoff)
      this.queue(`${record.id}|late|${record.at}`, record.dispatcher, `${HEAD}你派的${unitName(record.worker)}提交 2 小时了还没上线${stage ? `，现在卡在${stage}` : ''}：\n${line(record)}\n`
        + '看一下是不是出了问题；要用户决定的问他。')
    }
  }

  /** 交接完（汇总发过、或最终没成）的提交记录过一周清掉。 */
  private forget(): void {
    for (const record of listShipments(this.deps.handoff)) {
      const done = record.reported || record.state === 'failed'
      if (done && this.deps.now() - Date.parse(record.at) > KEEP_MS) dropShipment(record.id, this.deps.handoff)
    }
  }

  /** 发排着的消息：派活的会话停在选择题上先不发；它没了、或一天都没发出去，转告用户。 */
  private async flush(panes: Map<string, Pane>): Promise<void> {
    for (const note of listNotes(this.deps.handoff)) {
      const pane = panes.get(`hc:${note.to}`)
      const stale = this.deps.now() - Date.parse(note.at) > NOTE_TTL_MS
      if (!pane?.agent || stale) {
        try {
          await this.deps.notice(`dispatch|${note.key}`, `**派活的会话${pane?.agent ? ` ${note.to} 一天都没收下这条消息` : ` ${note.to} 已经不在了`}，转告你**\n\n${note.text.replace(HEAD, '')}`)
          dropNote(note.key, this.deps.handoff)
        } catch (error) { this.deps.log(`派活的消息转告不出去，下一分钟再试：${error instanceof Error ? error.message : error}`) }
        continue
      }
      if (pane.status === 'blocked') continue
      try {
        await this.deps.herdr.send(pane.id, note.text)
        dropNote(note.key, this.deps.handoff)
      } catch (error) { this.deps.log(`消息没发进终端 ${note.to}，下一分钟再试：${error instanceof Error ? error.message : error}`) }
    }
  }
}
