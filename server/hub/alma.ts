/** Alma 来源：把你在 Alma 里说的话变成事件。 */
import type { ActorRef, ThreadRef, Trigger } from '../core/index.ts'

export const ALMA = 'alma'
/** Alma 交给中台的一条消息；`title` 是 Alma 提交时附的标题，可以没有。 */
export interface AlmaMessage { id: string; conversation: string; text: string; at: string; title?: string }

/**
 * 每条新请求落在一个新线程上，不把整段主对话当成一个线程，否则你之后说的每句话都会被送给所有没结束的工单。
 * 传入 `thread` 时表示这条消息是在继续那个线程上的事，例如回答某张工单的待决定。
 */
export function almaTrigger(message: AlmaMessage, owner: ActorRef, thread?: ThreadRef): Trigger {
  const ref = thread ?? { source: ALMA, id: message.id }
  return {
    id: `${ALMA}:${message.id}`,
    source: ALMA,
    threads: [ref],
    actor: owner,
    human: true,
    addressed: 'direct',
    at: message.at,
    text: message.text,
    channel: { source: ALMA, thread: ref.id, address: { conversation: message.conversation } },
    meta: message.title ? { title: message.title } : {},
  }
}
