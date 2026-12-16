/**
 * 发送方：把发件箱里该主动告诉你的通知，一条一条交给通道发出去，发出去才记成已发。
 * 通道是 Alma 的（`notify: alma`，在中台进程里，要中台和 Alma 同机），
 * 或者收件服务那台的 apprise（`notify: apprise`，在中台进程里）。
 */
import type { OutboundMessage } from '../core/index.ts'
import { ALMA } from './alma.ts'
import type { HubMessage } from './notice.ts'

/**
 * 发通知的通道。`say` 交出一条，返回编号；`key` 相同的不该发两遍。`message` 是发件箱里的原样，要按通知种类分开发的通道（飞书）看它。
 * 有 `outcome` 的（Alma）要等它说完才算发出，`forget` 收拾用完的任务；没有的（apprise）`say` 成功就算发出。
 */
export interface Channel {
  say(key: string, text: string, message?: HubMessage): Promise<string>
  outcome?(job: string): Promise<{ done: false } | { done: true; said: string | null; failed?: string }>
  forget?(job: string): Promise<void>
}

/**
 * 只有事后才出现的通知要主动找你：待决定和结果。“已接单”和“拿不准没接”在你提需求的当时就有结论，
 * 由 Alma 在那一轮对话里直接说，不另起一轮。
 */
export const proactive = (message: OutboundMessage): boolean => message.kind === 'reply' && message.channel.source === ALMA

const squash = (text: string) => text.replace(/\s+/g, ' ').trim()

/** 发送方要的发件箱：取还没发的、记下已发。中台进程里就是账本的发件箱，执行方那边是隔着中台接口的。 */
export interface PendingBox {
  pending(): OutboundMessage[] | Promise<OutboundMessage[]>
  markSent(id: string): void | Promise<unknown>
}

export interface SenderOptions {
  /** 值得你知道但不用中断流程的情况，例如 Alma 把通知改写了。 */
  log?: (line: string) => void
  pollMs?: number
  /** 一条通知交给 Alma 之后最多等这么久；超时不算发出，下次接着等同一个任务。 */
  timeoutMs?: number
  /** 出错之后隔这么久再试。 */
  retryMs?: number
  now?: () => number
}

export class Sender {
  private readonly outbox: PendingBox
  private readonly channel: Channel
  private readonly options: Required<SenderOptions>
  private busy = false
  private stopped = false
  private retryAt = 0

  constructor(outbox: PendingBox, channel: Channel, options: SenderOptions = {}) {
    this.outbox = outbox
    this.channel = channel
    this.options = { log: line => { console.error(line) }, pollMs: 2000, timeoutMs: 180_000, retryMs: 30_000, now: Date.now, ...options }
  }

  /** 把等着的通知按顺序发完。上一轮还没发完，或者刚出过错还没到重试时间，就直接返回。 */
  async pump(): Promise<void> {
    if (this.busy || this.stopped || this.options.now() < this.retryAt) return
    this.busy = true
    try {
      for (let message = await this.next(); message && !this.stopped; message = await this.next()) await this.deliver(message)
    } catch (error) {
      this.retryAt = this.options.now() + this.options.retryMs
      if (!this.stopped) this.options.log(`通知没发出去，稍后重试：${error instanceof Error ? error.message : String(error)}`)
    } finally { this.busy = false }
  }
  /** 进程要退出了：不再发新的，正在等的那条留给下次启动接着等。 */
  stop(): void { this.stopped = true }

  private async next(): Promise<OutboundMessage | undefined> { return (await this.outbox.pending()).find(proactive) }

  private async deliver(message: OutboundMessage): Promise<void> {
    const channel = this.channel
    const job = await channel.say(message.id.slice(0, 12), message.text, message)
    const deadline = this.options.now() + this.options.timeoutMs
    // apprise 这种没有 outcome 的通道，交出去就算发了；Alma 要等它把话说完。
    if (channel.outcome) for (;;) {
      const outcome = await channel.outcome(job)
      if (outcome.done) {
        if (outcome.failed) {
          // 这个任务已经失败了，留着的话下次还会拿到它；删掉，下次重建一个。
          await channel.forget?.(job).catch(() => {})
          throw new Error(`Alma 没能说出这条通知：${outcome.failed}`)
        }
        if (squash(outcome.said ?? '') !== squash(message.text)) this.options.log(`Alma 改写了通知 ${message.id.slice(0, 12)}。原文：${squash(message.text)}｜它说的：${squash(outcome.said ?? '（空）')}`)
        break
      }
      if (this.stopped) throw new Error('进程正在退出')
      if (this.options.now() >= deadline) throw new Error('等了很久 Alma 还没说，可能它没在运行')
      await new Promise(resolve => setTimeout(resolve, this.options.pollMs))
    }
    await this.outbox.markSent(message.id)
    await channel.forget?.(job).catch(error => { this.options.log(`通知已发，但没删掉 Alma 里用完的任务 ${job}：${error instanceof Error ? error.message : String(error)}`) })
  }
}
