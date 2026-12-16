#!/usr/bin/env node
// 收件服务的入口（systemd 起）：配置全在环境变量里，令牌由 deploy/server/setup.sh 生成在 ~/.config/bruma-inbox/env。
import { mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Inbox, appriseTeller, startInbox } from '../server/inbox/inbox.ts'

const env = process.env
const need = name => {
  // 令牌太短等于没设：宁可起不来，也不带着空令牌对外收事件。
  if (!env[name] || env[name].length < 16) { console.error(`缺少 ${name}（至少 16 个字符）`); process.exit(2) }
  return env[name]
}
const writeToken = need('INBOX_WRITE_TOKEN'), readToken = need('INBOX_READ_TOKEN')
const db = env.INBOX_DB ?? join(homedir(), '.local', 'share', 'bruma-inbox', 'inbox.db')
mkdirSync(dirname(db), { recursive: true, mode: 0o700 })
const readVersion = () => { try { return readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'VERSION'), 'utf8').trim() || undefined } catch { return undefined } }
// 告警用 apprise 的 alerts 配置，中台自己的通知用 bruma 配置：渠道分开配。要用别的配置写进 ~/.config/bruma-inbox/env。
const apprise = env.APPRISE_URL ?? 'http://127.0.0.1:8000/notify/alerts'
const notify = env.APPRISE_NOTIFY_URL ?? 'http://127.0.0.1:8000/notify/bruma'

const inbox = new Inbox(db)
// 两份都按 Markdown 发：飞书发成卡片，告警的标题栏按 type 上色（P0/P1 红、别的告警橙、恢复绿）。
const running = await startInbox({ inbox, port: Number(env.INBOX_PORT ?? 8010), writeToken, readToken, tell: appriseTeller(apprise, fetch, 'markdown'),
  notify: appriseTeller(notify, fetch, 'markdown'), version: readVersion })
const version = readVersion()
console.log(`收件服务已启动：http://127.0.0.1:${running.port}${version ? `，版本 ${version.slice(0, 7)}` : ''}；事件存在 ${db}，通知交给 ${new URL(apprise).host}`)
const stop = async () => { await running.close(); inbox.close(); process.exit(0) }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
