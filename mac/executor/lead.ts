/**
 * 统筹（`alma lead`）的子会话做完后，归档它在 Alma 侧栏的对话：Alma 本机的 `POST /api/herdr/archive`，body `{ pane }`。
 * 归档是 Alma 记下会话编号再关掉标签页，侧栏的归档列表里能重开、接着原来的对话。没有文档（读 Alma 0.4.1782 的代码看出来的），
 * Alma 升级可能会变：调用只放这里。统筹的登记（派出了哪些子会话、标没标做完）在 guard.mjs 的 `leadThreads` 读。
 */

/** `archived`：归档了；`shell`：agent 已经退出、只剩 shell，Alma 重开不了，所以不归档。 */
export type Archived = 'archived' | 'shell'

export function almaArchive(base = 'http://localhost:23001', send: typeof fetch = fetch): (pane: string) => Promise<Archived> {
  const root = base.replace(/\/+$/, '')
  return async pane => {
    const response = await send(`${root}/api/herdr/archive`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pane }), signal: AbortSignal.timeout(30_000) })
    const data = await response.json().catch(() => undefined) as any
    // Alma 出错多半也回 200，错在 body 的 error 里。
    if (response.ok && data?.chat && !data.error) return 'archived'
    if (['unsupported_agent', 'no_agent_session'].includes(data?.error?.code)) return 'shell'
    throw new Error(`Alma 归档对话 ${pane}：${data?.error?.message ?? `HTTP ${response.status}`}`)
  }
}
