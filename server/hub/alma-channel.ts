/**
 * 往 Alma 说话的通道：建一个一次性定时任务，让 Alma 在主对话里答一轮，把通知原样说出来。
 * 只有这条路会推送到手机；直接往线程里写消息（thread notify）和外部消息（personal inbound）实测都推不到。
 */
import { execFile } from 'node:child_process'

export interface AlmaChannel {
  /** 让 Alma 把这段话原样说出来，返回任务编号。`key` 相同的只建一次任务，所以中途重启不会说两遍。 */
  say(key: string, text: string): Promise<string>
  /** 这个任务跑完没有；跑完了给出 Alma 实际说的话，出错了给出原因。 */
  outcome(job: string): Promise<{ done: false } | { done: true; said: string | null; failed?: string }>
  /** 删掉用完的任务，不让 Alma 的任务列表越积越多。 */
  forget(job: string): Promise<void>
}

/** 给 Alma 的提示：通知正文接在后面。 */
/**
 * 让 Alma 转述通知的提示。待决定末尾有一行 HTML 注释，是写给这一轮的：Alma 会把用户对这条消息的回复交还给这一轮，
 * 所以由它照注释把回答交回中台。注释本身不发给用户。
 */
export const RELAY_PROMPT = '下面是 bruma 中台要转给用户的一条通知。请把它原样发出来：一个字都不要改，不要加任何别的话，不要调用任何工具。'
  + '末尾如果有 <!-- --> 注释，那是写给你的说明：不要发出来；之后用户回复这条通知时你会被叫回来，到时照注释去做。\n\n'
/** Alma 把“送达成功”的标记放在运行记录的错误字段里，这不是出错。 */
const DELIVERED = '[Delivery Success]'
/** 旧版的任务名，只用来认出升级前建好、还没说完的任务。 */
const JOB_PREFIX = 'bruma-'
/**
 * 任务名会显示在 Alma 每条通知的顶上：写成人看得懂的“bruma 中台 · 需要你决定”，末尾带一小段编号区分。
 * 通知第一行开头有项目标记（【acme #7】）的，项目接在状态后面：“bruma 中台 · 需要你决定 · acme #7 · 编号”。
 */
export function jobName(key: string, text: string): string {
  const found = /^(?:【([^】\n]+)】)?\*\*(.+?)\*\*/.exec(text.trim())
  const head = found?.[2]?.trim(), project = found?.[1]?.trim()
  return `bruma 中台 · ${head || '通知'}${head && project ? ` · ${project}` : ''} · ${key.slice(0, 8)}`
}
const DELAY_MS = 10_000

export interface AlmaAccess {
  /** Alma 本机接口的地址。 */
  api?: string
  /** 运行 alma 命令，返回它的输出；测试时换成假的。 */
  run?: (args: string[]) => Promise<string>
  send?: typeof fetch
  now?: () => number
}
/** 运行 alma 命令的方法；`env` 不传就用当前进程的。 */
export const almaCommand = (env: NodeJS.ProcessEnv = process.env) => (args: string[]): Promise<string> => new Promise((resolve, reject) => {
  execFile('alma', args, { timeout: 60_000, env }, (error, stdout, stderr) => {
    if (error) reject(new Error(`alma ${args[0]} ${args[1] ?? ''} 失败：${(stderr || stdout || error.message).trim().slice(0, 300)}`))
    else resolve(stdout)
  })
})

export function almaChannel(access: AlmaAccess = {}): AlmaChannel {
  const api = (access.api ?? process.env.ALMA_API_URL ?? 'http://localhost:23001').replace(/\/+$/, '')
  const run = access.run ?? almaCommand()
  const send = access.send ?? fetch
  const now = access.now ?? Date.now
  async function get<T>(path: string): Promise<T> {
    const response = await send(api + path)
    if (!response.ok) throw new Error(`Alma 接口 ${path} 返回 HTTP ${response.status}`)
    return await response.json() as T
  }
  return {
    async say(key, text) {
      const name = jobName(key, text)
      const existing = (await get<{ id: string; name: string }[]>('/api/cron/jobs')).find(job => job.name === name || job.name === JOB_PREFIX + key)
      if (existing) return existing.id
      const personal = await get<{ threadId?: string; settings?: { threadId?: string } }>('/api/personal')
      const thread = personal.settings?.threadId ?? personal.threadId
      if (!thread) throw new Error('Alma 里还没有主对话，不知道该在哪说')
      const at = new Date(now() + DELAY_MS).toISOString()
      const output = await run(['cron', 'add', name, 'at', at, '--mode', 'main', '--thread-id', thread, '--timeout', '2m', '--prompt', RELAY_PROMPT + text])
      const id = /Job created: ([0-9a-f-]{36})/.exec(output)?.[1]
      if (!id) throw new Error(`没看懂 alma cron add 的输出：${output.trim().slice(0, 200)}`)
      return id
    },
    async outcome(job) {
      const [latest] = await get<{ completedAt?: string; result?: string; error?: string }[]>(`/api/cron/jobs/${encodeURIComponent(job)}/runs?limit=1`)
      if (!latest?.completedAt) return { done: false }
      const failed = latest.error && latest.error !== DELIVERED ? latest.error : undefined
      return { done: true, said: latest.result ?? null, ...(failed ? { failed } : {}) }
    },
    async forget(job) { await run(['cron', 'remove', job]) },
  }
}
