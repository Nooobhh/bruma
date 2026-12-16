/**
 * 往 apprise 发通知的通道（`notify: apprise`）：交给收件服务的 `/notify`，由它转给那台本机的 apprise（配置 bruma），
 * apprise 再发到配好的渠道（飞书群）。apprise 只在收件服务那台本机听，中台进不去，所以经收件服务转；用的是中台拉告警的那把令牌。
 */
import type { Channel } from './sender.ts'

/**
 * 通知原文是按 Markdown 写的：第一行当卡片标题（标题不认加粗，去掉 **），其余当正文。
 * 给 Alma 的注释不发；飞书卡片不认行内代码，反引号去掉。只有一行的，正文也用这一行。
 */
export function appriseNotice(text: string): { title: string; body: string } {
  const [first = '', ...rest] = text.replace(/<!--[\s\S]*?-->/g, '').replace(/`/g, '').trim().split('\n')
  const title = first.replace(/\*\*/g, '').trim()
  return { title, body: rest.join('\n').trim() || title }
}

export interface AppriseAccess {
  /** 收件服务的 `/notify` 地址。 */
  url: string
  /** 中台的令牌（和拉告警的同一把）。 */
  token: string
  send?: typeof fetch
}

export function appriseChannel(access: AppriseAccess): Channel {
  const send = access.send ?? fetch
  return {
    async say(key, text) {
      const response = await send(access.url, { method: 'POST', headers: { Authorization: `Bearer ${access.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(appriseNotice(text)), signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`收件服务没把通知发出去：HTTP ${response.status}`)
      return key
    },
  }
}
