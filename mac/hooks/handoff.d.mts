/** handoff.mjs 的类型：执行方（TypeScript）用；hook 那边直接用 .mjs。 */
export interface PushRecord { repo: string; branch: string; agent: string; session: string; transcript?: string; cwd: string; host: string; at: string }
export type ReturnRoute = 'hook' | 'resume' | 'fresh'
export interface ReturnRecord {
  repo: string
  number: number
  url: string
  title: string
  branch: string
  stage: 'review' | 'check' | 'merge'
  detail: string
  at: string
  owner?: PushRecord
  route: ReturnRoute
  /** 本机这个仓库的检出（项目目录）：找不到原会话时在这里找分支、开 worktree。 */
  local?: string
  /** 新开会话时修的目录。 */
  where?: string
  /** 意见交给了 herdr 里的哪个会话；提醒前靠它核对会话还在不在。 */
  pane?: string
  told?: { via: 'hook' | 'rewake' | 'herdr'; at: string }
  /** 项目名，通知第一行标它。 */
  project?: string
}
export function handoffDir(home?: string): string
export function notePush(record: PushRecord, dir?: string): void
export function pusher(repo: string, branch: string, dir?: string): PushRecord | undefined
export function saveReturn(record: ReturnRecord, dir?: string): void
export function loadReturn(repo: string, number: number, dir?: string): ReturnRecord | undefined
export function dropReturn(repo: string, number: number, dir?: string): void
export function listReturns(dir?: string): ReturnRecord[]
export function markTold(record: ReturnRecord, via: 'hook' | 'rewake' | 'herdr', at?: string, dir?: string): ReturnRecord
export function waitingFor(session: string, dir?: string): ReturnRecord[]
export function handoffText(record: ReturnRecord, where?: string): string
export function lastPush(session: string, dir?: string): number | undefined
export function claimWaiter(session: string, token: string, dir?: string): void
export function waiterOf(session: string, dir?: string): string | undefined
export function releaseWaiter(session: string, token: string, dir?: string): void
/** 一次派活：`key` 是 `terminal:<终端>`；`dispatcher` 是派活会话的终端（`t37`）。 */
export interface DispatchRecord { key: string; dispatcher: string; agent: string; session?: string; at: string }
export function noteDispatch(record: DispatchRecord, dir?: string): void
export function dispatchOf(key: string, dir?: string): DispatchRecord | undefined
export function listDispatches(dir?: string): DispatchRecord[]
export function dropDispatch(key: string, dir?: string): void
/** 一次提交。`worker` 是干活会话的终端，`dispatcher` 是派活会话的终端。 */
export interface ShipmentRecord {
  id: string
  repo: string
  branch: string
  /** 开了 PR：编号和链接。 */
  pr?: number
  url?: string
  /** 直接合入：合入的提交。 */
  commit?: string
  worker: string
  dispatcher: string
  at: string
  /** 过了这个时间还没上线就告诉派活会话。 */
  deadline: string
  state: 'waiting' | 'live' | 'failed'
  /** 上线的版本，或失败的原因。 */
  detail?: string
  /** 已经告诉过派活会话超时了。 */
  late?: boolean
  /** 已经算进一次“全部上线”的汇总了。 */
  reported?: boolean
}
export function saveShipment(record: ShipmentRecord, dir?: string): void
export function shipmentOf(id: string, dir?: string): ShipmentRecord | undefined
export function listShipments(dir?: string): ShipmentRecord[]
export function dropShipment(id: string, dir?: string): void
/** herdr 里的会话一轮停下了：`worker` 是它的终端，`text` 是它最后说的话。 */
export interface StopRecord { worker: string; text: string; at: string; session?: string }
export function noteStop(record: StopRecord, dir?: string): void
export function listStops(dir?: string): StopRecord[]
export function dropStop(record: StopRecord, dir?: string): void
/** 派出去的会话能不能提交：上次停下的时间、上次被说“提交”的时间。 */
export interface GateRecord { worker: string; stoppedAt?: string; approvedAt?: string }
export function noteGate(worker: string, patch: Partial<GateRecord>, dir?: string): void
export function gateOf(worker: string, dir?: string): GateRecord | undefined
/** 要发给派活会话的一句话；`about` 是发不到时转告用户用的标题。 */
export interface NoteRecord { key: string; to: string; text: string; at: string; about?: string }
export function queueNote(note: NoteRecord, dir?: string): boolean
export function listNotes(dir?: string): NoteRecord[]
export function dropNote(key: string, dir?: string): void
/** 统筹做完的子会话（`pane` 是 `hc:t7p`）从 `at` 起可以收了。 */
export interface LingerRecord { pane: string; at: string }
export function noteLinger(record: LingerRecord, dir?: string): void
export function listLingers(dir?: string): LingerRecord[]
export function dropLinger(pane: string, dir?: string): void
