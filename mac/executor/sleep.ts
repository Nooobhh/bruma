/**
 * Alma 会把闲着的 herdr 会话休眠：杀掉 agent、只留 shell，记下会话编号，叫醒时在原窗口 `--resume` 接上
 * （闲 30 分钟睡，Alma 自己开的 10 分钟）。执行方直接用 hc 发话、不经 Alma，Alma 不会替它叫醒；不认得的话，睡着的会话
 * 看着就像不在了：给派活方的消息转给你、打回另开一个窗口续同一个会话（你在 Alma 里点开原窗口，它又续一份）。
 * 所以把 herdr 包一层：睡着的报成在、空闲，往它发话前先叫醒。叫不醒的之后按不在了办，不每分钟再叫一遍。
 * 接口是 Alma 本机的 `GET /api/herdr/sleeping`、`POST /api/herdr/wake`，没有文档（读 Alma 0.4.1399 的代码看出来的），
 * 调用只放在这里；Alma 没开、读不懂就照没有睡着的办（和 Alma 加休眠之前一样）。
 */
import type { Herdr, Pane } from './herdr.ts'

/** 一个睡着的会话：它的 agent 和会话编号。 */
export interface Asleep { agent: string; session: string }
export interface Sleep {
  /** 睡着的会话，按会话编号（`hc:t4z`）。Alma 没开、接口变了就抛错。 */
  asleep(): Promise<Map<string, Asleep>>
  /** 叫醒：Alma 在原窗口起好 agent 才返回。 */
  wake(pane: string): Promise<void>
}

export function almaSleep(base = 'http://localhost:23001', send: typeof fetch = fetch): Sleep {
  const root = base.replace(/\/+$/, '')
  const call = async (method: string, path: string, body: unknown, ms: number): Promise<any> => {
    const response = await send(root + path, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(ms) })
    const data = await response.json().catch(() => undefined) as any
    if (!response.ok || !data || data.error) throw new Error(`Alma ${path}：${data?.error?.message ?? `HTTP ${response.status}`}`)
    return data
  }
  return {
    async asleep() {
      const { panes } = await call('GET', '/api/herdr/sleeping', undefined, 3_000)
      if (!Array.isArray(panes)) throw new Error('Alma 的休眠列表读不懂（接口可能变了）')
      // 正在睡下去的（asleep 还没置上）不算：agent 还没杀掉，叫醒会扑空。
      return new Map(panes.filter(item => item?.asleep === true && typeof item.pane_id === 'string' && typeof item.agent_session?.value === 'string')
        .map(item => [item.pane_id as string, { agent: String(item.agent_session.agent ?? item.agent), session: item.agent_session.value as string }]))
    },
    // Alma 起好 agent、等它空下来（自己最多等 15 秒）才回，给足一分钟。
    async wake(pane) { await call('POST', '/api/herdr/wake', { pane }, 60_000) },
  }
}

/** 叫醒后 agent 起来、空下来才发话；最多再等这么久。 */
const READY_MS = 60_000
const STEP_MS = 1_000
const READY = ['idle', 'done']
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

/** 认得 Alma 休眠的 herdr：睡着的报成在、空闲（带 `asleep` 和会话编号），发话前先叫醒；多一个 `wake`。 */
export function waking(herdr: Herdr, sleep: Sleep, options: { log?: (line: string) => void; pause?: (ms: number) => Promise<void> } = {}): Herdr {
  const log = options.log ?? (() => {})
  const pause = options.pause ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  /** 叫不醒的会话：之后按不在了办（另开、转告你），不每分钟再叫一遍。 */
  const failed = new Set<string>()
  let unreadable = false
  const asleep = async (): Promise<Map<string, Asleep>> => {
    try {
      const found = await sleep.asleep()
      unreadable = false
      return found
    } catch (error) {
      if (!unreadable) log(`读不了 Alma 的休眠列表，睡着的会话先按不在了办：${message(error)}`)
      unreadable = true
      return new Map()
    }
  }
  const wake = async (pane: string): Promise<void> => {
    try {
      await sleep.wake(pane)
      for (let waited = 0; ; waited += STEP_MS) {
        const now = (await herdr.panes()).get(pane)
        if (now?.agent && READY.includes(now.status)) break
        if (waited >= READY_MS) throw new Error(`叫醒后 ${READY_MS / 1000} 秒 agent 还没准备好`)
        await pause(STEP_MS)
      }
    } catch (error) {
      failed.add(pane)
      const why = `没能叫醒 Alma 休眠的会话 ${pane}，之后按不在了办：${message(error)}`
      log(why)
      throw new Error(why)
    }
    log(`叫醒了 Alma 休眠的会话 ${pane}`)
  }
  return {
    ...herdr,
    async panes(all) {
      const [panes, sleeping] = await Promise.all([herdr.panes(all), asleep()])
      for (const [id, { agent, session }] of sleeping) {
        const pane = panes.get(id)
        if (!pane || pane.agent || failed.has(id)) continue
        panes.set(id, { ...pane, agent, status: 'idle', asleep: true, session } satisfies Pane)
      }
      return panes
    },
    async send(pane, text) {
      if (!failed.has(pane) && (await asleep()).has(pane)) await wake(pane)
      await herdr.send(pane, text)
    },
    async wake(pane) {
      if (!failed.has(pane) && (await asleep()).has(pane)) await wake(pane)
    },
  }
}
