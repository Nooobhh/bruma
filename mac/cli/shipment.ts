/**
 * `bruma ship` 合入或开 PR 之后，记下这次提交是谁派的活：上线了、没成、超时，执行方据此把结果发回派活的会话（见 executor/dispatch.ts）。
 * 只记 herdr 里干活的会话（有 `HC_TERMINAL_ID`）；中台派的工单（分支 `bruma/<8位>`）有自己的回报，不记；找不到派活方也不记。
 * 记不成不影响提交本身：出错就跳过。
 */
import { dispatchOf, gateOf, saveShipment, shipmentOf, type ShipmentRecord } from '../hooks/handoff.mjs'
import { dispatcherOf, leadThreads, type LeadThread } from '../hooks/guard.mjs'
import type { Shipped } from './ship.ts'

/** 提交后最多等多久上线；过了还没上线就告诉派活方。 */
export const SHIP_DEADLINE_MS = 2 * 3600_000
/** 中台派的工单的分支。 */
export const TICKET_BRANCH = /^bruma\/[0-9a-f]{8}$/

export interface ShipmentDeps {
  /** 干活会话的 herdr 终端（`HC_TERMINAL_ID`）。 */
  terminal: string | undefined
  /** 统筹派出去的子会话；不给就读 Alma 的统筹登记。 */
  threads?: () => LeadThread[]
  /** 这个终端是在哪个终端里起的（`hc run` 的父终端，`hc:t37`）。 */
  parent(pane: string): Promise<string | undefined>
  handoff?: string
  now?: () => number
}

/** 谁派的活（guard.mjs 的 `dispatcherOf`，和记派活登记用同一份）。 */
const dispatcherFor = (worker: string, deps: Pick<ShipmentDeps, 'threads' | 'parent' | 'handoff'>) =>
  dispatcherOf(worker, { threads: deps.threads ?? leadThreads, parent: deps.parent, dispatchOf: key => dispatchOf(key, deps.handoff) })

/**
 * 派出去的会话提交前要派活方点头：还有要用户定的事就不交付。它停下时最后说的话转给派活方（统筹的子会话由 Alma 报给统筹，别的由 executor/dispatch.ts 转），
 * 派活方按推荐定（重要的问用户），全部确定后回一句以“提交”开头的话，它改完才能 ship。没有派活方的（Alma 派的、中台工单、你自己开的）不管。
 * 返回拦下的原因；放行返回 undefined。
 */
export async function shipBlocked(deps: Pick<ShipmentDeps, 'terminal' | 'threads' | 'parent' | 'handoff'>): Promise<string | undefined> {
  const worker = deps.terminal
  if (!worker) return undefined
  const dispatcher = await dispatcherFor(worker, deps)
  if (!dispatcher) return undefined
  const gate = gateOf(worker, deps.handoff)
  if (gate?.approvedAt && (!gate.stoppedAt || Date.parse(gate.approvedAt) > Date.parse(gate.stoppedAt))) return undefined
  return `这件活是终端 ${dispatcher} 派的，它还没说“提交”，先不交付。`
    + '把做完的情况和还要定的事写在最后，并写明“定好后回我一句以‘提交’开头的话，我才能提交”，停下这一轮：你最后说的话会转给它，它回了以“提交”开头的话，照它说的改完再 bruma ship。'
}

export async function noteShipment(done: Shipped, deps: ShipmentDeps): Promise<ShipmentRecord | undefined> {
  if (done.kind !== 'landed' && done.kind !== 'handed') return undefined
  const worker = deps.terminal
  if (!worker || TICKET_BRANCH.test(done.branch)) return undefined
  const dispatcher = await dispatcherFor(worker, deps)
  if (!dispatcher) return undefined
  const now = (deps.now ?? Date.now)()
  const base = { repo: done.repo, branch: done.branch, worker, dispatcher }
  let record: ShipmentRecord
  if (done.kind === 'handed') {
    const id = `${done.repo}#${done.branch}`
    const pr = Number(/\/pull\/(\d+)/.exec(done.url)?.[1]) || undefined
    // 同一个 PR 再跑一次 ship（比如改了说明）：还在等的不重新计时。
    const earlier = shipmentOf(id, deps.handoff)
    const keep = earlier?.state === 'waiting' ? { at: earlier.at, deadline: earlier.deadline, ...(earlier.late ? { late: true } : {}) } : undefined
    record = { id, ...base, ...(pr ? { pr } : {}), url: done.url, at: new Date(now).toISOString(), deadline: new Date(now + SHIP_DEADLINE_MS).toISOString(), ...keep, state: 'waiting' }
  } else {
    // 不用发布的（只改文档、项目没配发布）合入就算上线了。
    record = { id: `${done.repo}@${done.commit}`, ...base, commit: done.commit, at: new Date(now).toISOString(), deadline: new Date(now + SHIP_DEADLINE_MS).toISOString(),
      state: done.publishes ? 'waiting' : 'live', ...(done.publishes ? {} : { detail: '合入了，不用单独发布' }) }
  }
  saveShipment(record, deps.handoff)
  return record
}
