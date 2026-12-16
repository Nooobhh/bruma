/**
 * 工单跟随的 GitHub PR。agent 报做完时摘要里附了项目仓库的 PR 链接，工单就跟随这个 PR 的线程；PR 合并并核对上线后
 * 由执行方告诉中台关掉，工单才结束。交付状态本身以 GitHub 为准，中台只记“跟着哪个 PR、关没关”。
 */
import { latestReport, liveTicket } from '../core/index.ts'
import type { ThreadRef, Ticket } from '../core/index.ts'

export const GITHUB = 'github'
export interface PullRequest { repo: string; number: number; url: string }

/** 一段话里第一个指向 `repo` 的 PR 链接。agent 报做完时会在摘要里附上它开的 PR。 */
export function findPr(text: string, repo: string): PullRequest | undefined {
  for (const found of text.matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g)) {
    if (found[1]!.toLowerCase() === repo.toLowerCase()) return { repo: found[1]!, number: Number(found[2]), url: `https://github.com/${found[1]}/pull/${found[2]}` }
  }
  return undefined
}
export const prThread = (pr: Pick<PullRequest, 'repo' | 'number'>): ThreadRef => ({ source: GITHUB, id: `${pr.repo}#${pr.number}` })

/** 工单自己开的、还没关的 PR。 */
export function openPr(ticket: Ticket): PullRequest | undefined {
  const follow = ticket.follows?.find(item => item.own && !item.closed && item.thread.startsWith(`${GITHUB}:`))
  const found = follow && /^github:(.+)#(\d+)$/.exec(follow.thread)
  return found ? { repo: found[1]!, number: Number(found[2]), url: `https://github.com/${found[1]}/pull/${found[2]}` } : undefined
}

/** 工单自己开的 PR，关了的也算，取最近跟上的那个：给通知标编号用。 */
export function ownPr(ticket: Ticket): PullRequest | undefined {
  const follow = ticket.follows?.filter(item => item.own && item.thread.startsWith(`${GITHUB}:`)).at(-1)
  const found = follow && /^github:(.+)#(\d+)$/.exec(follow.thread)
  return found ? { repo: found[1]!, number: Number(found[2]), url: `https://github.com/${found[1]}/pull/${found[2]}` } : undefined
}

/** 等着交付：工单跟着自己开的 PR，最近一条回报是就绪或交付中（交付到一半执行方重启了）。 */
export function awaitsDelivery(ticket: Ticket): boolean {
  const state = latestReport(ticket)?.state
  return liveTicket(ticket) && !!openPr(ticket) && (state === 'ready' || state === 'waiting')
}
