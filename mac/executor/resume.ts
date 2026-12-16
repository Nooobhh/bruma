/**
 * 远程接着做：把开发线上记着的一个会话在 herdr 里续上（`claude --resume`、`codex resume`），手机上就能接管。
 * 只在你明说要接着做时才续；中台不会自己去动你的会话。
 */
import { SESSION_LABEL, type Herdr } from './herdr.ts'

/** 开发线上的一个会话，续接要用到的那几项。 */
export interface Resumable { agent: string; session: string; host: string; cwd: string; root?: string }
export interface ResumableLine { branch: string; sessions: Resumable[] }

export class ResumeError extends Error {}

/** 挑要续的会话：点了分支就是那条线，没点就是最近有动静的那条；取线上最近的那个会话。 */
export function pick(lines: readonly ResumableLine[], branch?: string): { branch: string; session: Resumable } {
  if (!lines.length) throw new ResumeError('这个项目最近没有开发会话的记录（加 --all 看更早的）')
  const line = branch === undefined ? lines[0]! : lines.find(item => item.branch === branch)
  if (!line) throw new ResumeError(`没有分支 ${branch} 上的开发线。有的是：${lines.map(item => item.branch || '（不在分支上）').join('、')}`)
  return { branch: line.branch, session: line.sessions[0]! }
}

/** 跟在 agent 后面、让它接着某个会话的参数。 */
export function resumeArgs(session: Pick<Resumable, 'agent' | 'session'>): string[] {
  if (session.agent === 'claude') return ['--resume', session.session]
  if (session.agent === 'codex') return ['resume', session.session]
  throw new ResumeError(`不知道怎么续接 ${session.agent} 的会话`)
}

/**
 * 在 herdr 里续上这个会话，返回会话编号。已经续过、那个会话还开着，就直接用它，不再开一个；
 * Alma 把握着这个会话的窗口休眠了，就叫醒它接着用：另开一个的话，你在 Alma 里点开原窗口时它会再续一份，两边跑同一个会话。
 * `host` 是这台机器的名字：会话在别的机器上的续不了。`exists` 看目录还在不在（worktree 可能已经删了）。
 */
export async function resume(herdr: Herdr, session: Resumable, options: { host: string; exists: (path: string) => boolean }): Promise<{ pane: string; reused: boolean }> {
  if (session.host !== options.host) throw new ResumeError(`这个会话在 ${session.host} 上，这台机器是 ${options.host}，续不了`)
  if (!options.exists(session.cwd)) throw new ResumeError(`会话原来的目录已经不在了：${session.cwd}`)
  const args = resumeArgs(session)
  const key = `${session.agent}:${session.session}`
  const live = await herdr.panes()
  const already = (await herdr.labelled(SESSION_LABEL, key)).find(pane => live.get(pane)?.agent)
    ?? [...live.values()].find(pane => pane.asleep && pane.session === session.session)?.id
  if (already) {
    // 叫不醒（起不来）就按不在了办，往下另开。
    const awake = !live.get(already)?.asleep || await herdr.wake?.(already).then(() => true, () => false)
    if (awake) return { pane: already, reused: true }
  }
  const pane = await herdr.open({ cwd: session.cwd, agent: session.agent, folder: session.root ?? session.cwd, labels: { [SESSION_LABEL]: key }, args })
  return { pane, reused: false }
}
