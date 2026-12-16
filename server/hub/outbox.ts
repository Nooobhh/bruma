/** 内存发件箱：核心域把要发的消息排在这里，发送方之后取走。 */
import type { OutboundMessage, ReplyStatus } from '../core/index.ts'
import type { HubOutbox } from './store.ts'

export class MemoryOutbox implements HubOutbox {
  private readonly rows = new Map<string, { message: OutboundMessage; status: ReplyStatus }>()
  send(message: OutboundMessage): void {
    if (!this.rows.has(message.id)) this.rows.set(message.id, { message, status: 'pending' })
  }
  status(id: string): ReplyStatus | undefined { return this.rows.get(id)?.status }
  /** 撤回还没发出去的消息；已经发出的不动。 */
  withdraw(id: string): void {
    if (this.rows.get(id)?.status === 'pending') this.rows.delete(id)
  }
  /** 还没发出去的消息，按排队顺序。 */
  pending(): OutboundMessage[] {
    return [...this.rows.values()].filter(row => row.status === 'pending').map(row => row.message)
  }
  markSent(id: string): void {
    const row = this.rows.get(id)
    if (row) row.status = 'sent'
  }
}
