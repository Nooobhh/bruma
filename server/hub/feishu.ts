/**
 * 飞书应用机器人（bruma）：把待决定发成带选项按钮的卡片；你点的按钮经长连接回到中台，直接记成回答，不经 Alma 转述。
 * 你自己开的 PR 一个一张主卡，跟着交付的进度换状态，这个 PR 的通知回在主卡的话题里。
 * 别的通知照旧交给 apprise；卡片发不出去时待决定也改发 apprise 的文字版（带编号，跟 Alma 说照样能答）。
 * 只在中台进程里用：`notify: apprise` 且配了 feishu.env 才开。同一个应用只有一个长连接客户端收得到点击，联调别拿正式应用去连。
 */
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { UserError, type Ticket } from '../core/index.ts'
import { appriseNotice } from './apprise-channel.ts'
import { ownPr } from './github.ts'
import type { Hub } from './hub.ts'
import type { ApprovalDecision, ApprovalReason, ApprovalRequest, ApprovalTest } from './store.ts'
import { envFile } from '../../shared/jev-config.ts'
import { tag, type PrState, type Tone } from '../../shared/notice.ts'
import type { Channel } from './sender.ts'

export const FEISHU_ENV_FILE = join(homedir(), '.config', 'bruma', 'feishu.env')

/**
 * 应用的凭据；`chat` 是发卡片的群，机器人只在一个群里时可以不写，按钮只认这个群的群主。
 * `alertChat` 是告警群：告警开出来的单，待决定卡片发到那里；不写就都发 `chat`。
 */
export interface FeishuConfig { appId: string; appSecret: string; chat?: string; alertChat?: string }

/** 从环境变量读，没有再读 `file`（每行 KEY=VALUE）。都没有就是没接飞书；只给了一半报错。 */
export function loadFeishuConfig(env: Record<string, string | undefined> = process.env, file = FEISHU_ENV_FILE): FeishuConfig | undefined {
  const values = envFile(file)
  const appId = env.FEISHU_APP_ID || values.FEISHU_APP_ID, appSecret = env.FEISHU_APP_SECRET || values.FEISHU_APP_SECRET
  if (!appId && !appSecret) return undefined
  if (!appId || !appSecret) throw new Error(`FEISHU_APP_ID 和 FEISHU_APP_SECRET 要一起给：设成环境变量，或写进 ${file}（每行 KEY=VALUE）`)
  const chat = env.FEISHU_CHAT || values.FEISHU_CHAT, alertChat = env.FEISHU_ALERT_CHAT || values.FEISHU_ALERT_CHAT
  return { appId, appSecret, ...(chat ? { chat } : {}), ...(alertChat ? { alertChat } : {}) }
}

export type Card = Record<string, unknown>
/** 卡片回调里用到的几项（SDK 已把 header 和 event 摊平到顶层）。 */
export interface Click { operator?: { open_id?: string }; action?: { value?: unknown } }
/** 回给飞书的话：toast 一定有，`card` 是要当场换上的卡片。 */
export interface ClickReply { toast: { type: 'success' | 'info' | 'warning' | 'error'; content: string }; card?: { type: 'raw'; data: Card } }

/** 用到的飞书接口；测试里换成假的。 */
export interface FeishuApi {
  /** 机器人在的群，带群主的 open_id。 */
  chats(): Promise<{ id: string; name: string; owner: string }[]>
  /** 往群里发一张卡片，返回消息编号。 */
  send(chat: string, card: Card): Promise<string>
  /** 回复进一条消息的话题里。 */
  reply(message: string, card: Card): Promise<void>
  /** 把发过的卡片换成新的（卡片要带 update_multi）。 */
  update(message: string, card: Card): Promise<void>
  /** 连上长连接收按钮点击；`click` 的返回值就是回给飞书的话。SDK 自己断线重连。 */
  listen(click: (data: Click) => Promise<ClickReply>): void
  /** 长连接现在连没连着：没连着时卡片发得出去，点了却回不来。 */
  connected(): boolean
}

/** 飞书的接口多久不回就算失败（待决定改发文字版）。 */
const REQUEST_MS = 10_000

/** 真的飞书：SDK 只在这里用到，用时才加载（执行方不用它）。 */
export async function larkApi(config: FeishuConfig, log: (line: string) => void): Promise<FeishuApi> {
  const Lark = await import('@larksuiteoapi/node-sdk')
  // SDK 的请求默认不限时：线路断了、长连接还没察觉时一直挂着，发送方一条条发，后面的通知都得等。
  Lark.defaultHttpInstance.defaults.timeout = REQUEST_MS
  const base = { appId: config.appId, appSecret: config.appSecret, loggerLevel: Lark.LoggerLevel.warn }
  const client = new Lark.Client(base)
  const ws = new Lark.WSClient({ ...base,
    onReady: () => { log('飞书长连接连上了：待决定发成按钮卡片') },
    onError: error => { log(`飞书长连接没连上：${error.message}；待决定改发文字版`) } })
  const checked = <T>(what: string, result: { code?: number; msg?: string; data?: T }): T | undefined => {
    if (result.code) throw new Error(`飞书${what}失败：${result.code} ${result.msg ?? ''}`.trim())
    return result.data
  }
  return {
    async chats() {
      const data = checked('列群', await client.im.chat.list({ params: { user_id_type: 'open_id', page_size: 100 } }))
      return (data?.items ?? []).map(item => ({ id: item.chat_id ?? '', name: item.name ?? '', owner: item.owner_id ?? '' }))
    },
    async send(chat, card) {
      const id = checked('发卡片', await client.im.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: chat, msg_type: 'interactive', content: JSON.stringify(card) } }))?.message_id
      if (!id) throw new Error('飞书发卡片没回消息编号')
      return id
    },
    async reply(message, card) {
      checked('回话题', await client.im.message.reply({ path: { message_id: message }, data: { msg_type: 'interactive', content: JSON.stringify(card), reply_in_thread: true } }))
    },
    async update(message, card) {
      checked('改卡片', await client.im.message.patch({ path: { message_id: message }, data: { content: JSON.stringify(card) } }))
    },
    listen(click) {
      // SDK 的类型里没有这个回调的处理函数签名，按文档的写法注册。
      const handlers = { 'card.action.trigger': click } as unknown as Parameters<InstanceType<typeof Lark.EventDispatcher>['register']>[0]
      void ws.start({ eventDispatcher: new Lark.EventDispatcher({}).register(handlers) })
    },
    connected: () => ws.getConnectionStatus().state === 'connected',
  }
}

export interface Room { chat: string; owner: string }
/**
 * 机器人在哪个群、群主是谁（只认群主点的按钮，你建的群群主就是你）。每次都去问飞书，群主换了人马上按新的认。
 * 写了 `chat` 就用那个群；没写时机器人只能在一个群里，多了说清有哪些、让你挑。
 */
export function room(api: FeishuApi, chat?: string): () => Promise<Room> {
  return async () => {
    const chats = await api.chats()
    const picked = chat ? chats.find(item => item.id === chat) : chats.length === 1 ? chats[0] : undefined
    if (picked?.owner) return { chat: picked.id, owner: picked.owner }
    throw new Error(chat ? `机器人不在 FEISHU_CHAT 写的群 ${chat} 里，或者认不出那个群的群主`
      : chats.length ? `机器人在 ${chats.length} 个群里（${chats.map(item => `${item.name} ${item.id}`).join('、')}），在 feishu.env 写 FEISHU_CHAT 指定一个`
      : '机器人还没进群：在群设置的群机器人里把应用加进去')
  }
}

const BUTTON_MAX = 100
/**
 * 问你的卡片：标题和正文取通知原文（和 apprise 那边同一份整理），正文一行不删（选项列表也留着，按钮上截断的字在这里看全）；
 * 下面每个选项一个按钮，推荐的那个高亮。
 */
export function askCard(ticket: Ticket, text: string): Card {
  const attention = ticket.attention!, options = attention.options ?? []
  const { title, body } = appriseNotice(text)
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: title } },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: body } },
      { tag: 'action', actions: options.map(option => ({ tag: 'button', type: option === attention.fallback ? 'primary' : 'default',
        text: { tag: 'plain_text', content: option.length > BUTTON_MAX ? `${option.slice(0, BUTTON_MAX - 1)}…` : option },
        value: { attention: attention.id, option } })) },
    ],
  }
}
/** 答过之后的卡片：按钮去掉，标题换成选了什么，正文留着问题。 */
export function doneCard(ticket: Ticket, option: string, how: string): Card {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: 'green', title: { tag: 'plain_text', content: `${tag(ticket.project, ownPr(ticket)?.number)}已选：${option}（${ticket.title}）` } },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: `${ticket.attention?.question ?? ''}\n\n${how}`.trim() } }],
  }
}

const COLORS: Record<Tone, string> = { success: 'green', warning: 'orange', failure: 'red', muted: 'grey', info: 'blue' }
/** 卡片上的“放行合并”按钮：点了放行的是哪个 PR 的哪个头提交。 */
export interface Approve { pr: string; head: string; reason?: ApprovalReason; evalRef?: string; tests?: ApprovalTest[]; testId?: string; test?: string; evidence?: string; evidenceFiles?: Record<string, string>; decision?: ApprovalDecision }
/** PR 通知的卡片（回进话题的）：标题、正文取通知原文（和 apprise 那边同一份整理），颜色按 `tone`；等你放行的带一个“放行合并”按钮。 */
export function prCard(title: string, body: string, tone: Tone = 'info', approve?: Approve): Card {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: COLORS[tone], title: { tag: 'plain_text', content: title } },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: body } },
      ...(approve ? [{ tag: 'action', actions: approvalButtons(title, approve) }] : [])],
  }
}
function approvalButtons(title: string, approval: Approve): Record<string, unknown>[] {
  const decisions: ApprovalDecision[] = approval.reason === 'evaluator-dispute' ? ['invalid', 'counterexample', 'uphold'] : approval.reason === 'high-risk' ? ['confirm'] : ['approve']
  const labels: Record<ApprovalDecision, string> = { approve: '放行合并', invalid: '判定测试无效', counterexample: '记录为反例', uphold: '维持测试，退回作者', confirm: '确认高风险合并' }
  const tests = approval.reason === 'evaluator-dispute' ? approval.tests ?? [{ testId: approval.testId ?? '', kind: '', scenario: '', expect: '', failure: approval.test ?? '' }] : [undefined]
  return tests.flatMap(test => decisions.map(decision => ({ tag: 'button', type: decision === 'uphold' ? 'default' : 'primary', text: { tag: 'plain_text', content: test ? `${test.testId}: ${labels[decision]}` : labels[decision] },
    value: { approve: approval.pr, head: approval.head, reason: approval.reason ?? 'review-limit', decision, ...(approval.evalRef ? { evalRef: approval.evalRef } : {}), ...(test ? { testId: test.testId, kind: test.kind, scenario: test.scenario, expect: test.expect, failure: test.failure } : {}), ...(approval.test ? { test: approval.test } : {}), ...(approval.evidence ? { evidence: approval.evidence } : {}), ...(approval.evidenceFiles ? { evidenceFiles: approval.evidenceFiles } : {}), ...(approval.tests ? { tests: approval.tests } : {}), title } })))
}
/** 点了放行之后换上的卡片：按钮去掉，说清放行了哪个头提交、接下来怎么走。 */
export function approvedCard(title: string, approve: Approve): Card {
  const [repo, number] = approve.pr.split('#')
  return prCard(title, `已放行头提交 ${approve.head.slice(0, 7)}：交付下一轮照常合并、发布，上线后在这个话题里说。https://github.com/${repo}/pull/${number}`)
}

/** 状态什么时候变的，按北京时间写到分钟：月-日 时:分。 */
const clock = (at: string): string => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(at)).map(part => [part.type, part.value]))
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}
/**
 * PR 的主卡（群里一个 PR 一条）：标题是项目、编号和现在到哪一步了，颜色跟着状态；正文只有 PR 标题、分支、什么时候变的和链接。
 * 审查意见、合并上线这些细节都在话题里，不上主卡。
 */
export function mainCard(pr: string, state: PrState & { tone?: Tone; at?: string }): Card {
  const number = Number(pr.split('#')[1])
  const facts = [state.branch ? `分支 ${state.branch}` : '', state.at ? `${clock(state.at)} 更新` : ''].filter(Boolean).join(' · ')
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: COLORS[state.tone ?? 'info'], title: { tag: 'plain_text', content: `${tag(state.project, number)}${state.status}` } },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: [`**${state.title}**`, facts, `[打开 PR](${state.url})`].filter(Boolean).join('\n') } }],
  }
}
/** PR 说明太长就截到这么多字：卡片整张不能超过 30 KB，后面的去 PR 上看。 */
export const SUMMARY_MAX = 3000
/**
 * 开主卡时发进话题的头一条：这次合并的内容，就是 PR 说明（bruma ship 提交时写的那份）。
 * 飞书卡片不认标题和行内代码：标题行改成加粗，反引号去掉；给人看不到的注释不发。
 */
export function summaryCard(state: Pick<PrState, 'url' | 'summary'>): Card {
  const text = (state.summary ?? '').replace(/<!--[\s\S]*?-->/g, '').replace(/`/g, '').replace(/^#{1,6}\s+(.+)$/gm, '**$1**').trim()
  const body = !text ? 'PR 没写说明。' : text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX)}…\n\n（太长了，后面的看 PR）` : text
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { template: 'grey', title: { tag: 'plain_text', content: '这次合并的内容' } },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content: `${body}\n\n[打开 PR](${state.url})` } }],
  }
}

/** 飞书上的 PR 主卡：`show` 照账本里的状态画主卡，`reply` 往主卡的话题里回一条。 */
export interface PrBoard {
  /** 主卡换成账本里这个 PR 现在的状态：还没发过就发进主群。出错只记一笔，下一次状态变了再画。 */
  show(pr: string): Promise<void>
  /** 回进这个 PR 主卡的话题；还没有主卡先开一张。开不成（还没有状态、飞书出错）就抛出来，由调用方改发 apprise。 */
  reply(pr: string, card: Card): Promise<void>
}
/**
 * 同一个 PR 的事一件一件做：报进度和发通知几乎同时来，并着做会开出两张主卡。
 * 开主卡时先发主卡、记下编号，再把这次合并的内容回进话题；那一条没回成只记一笔，主卡和后面的通知照常。
 * 主卡改不了（飞书只让改一段时间内的）也只记一笔，话题里照样回。
 */
export function prBoard(options: { hub: Hub; api: FeishuApi; room: () => Promise<Room>; log: (line: string) => void }): PrBoard {
  const { hub, api, log } = options
  const queues = new Map<string, Promise<unknown>>()
  const serial = <T>(pr: string, step: () => Promise<T>): Promise<T> => {
    const run = (queues.get(pr) ?? Promise.resolve()).then(step)
    const done = run.catch(() => {})
    queues.set(pr, done)
    void done.then(() => { if (queues.get(pr) === done) queues.delete(pr) })
    return run
  }
  const why = (error: unknown) => error instanceof Error ? error.message : String(error)
  /** 照账本画主卡，返回主卡的消息编号；改版前的主卡没有状态，不画、接着用它的话题。 */
  const draw = async (pr: string): Promise<string | undefined> => {
    const card = hub.prCards.get(pr)
    if (!card?.status || !card.project || !card.title || !card.url) return card?.message
    const state = { ...card, project: card.project, title: card.title, url: card.url, status: card.status }
    if (card.message) {
      await api.update(card.message, mainCard(pr, state)).catch((error: unknown) => { log(`${pr} 的主卡没改成：${why(error)}`) })
      return card.message
    }
    const message = await api.send((await options.room()).chat, mainCard(pr, state))
    // 发主卡的工夫里状态可能又变了：只补上编号，状态以账本为准（变了的那次排在后面，会再画一遍）。
    hub.prCards.save(pr, { ...hub.prCards.get(pr), message })
    await api.reply(message, summaryCard(state)).catch((error: unknown) => { log(`${pr} 这次合并的内容没回进话题：${why(error)}`) })
    return message
  }
  return {
    show: pr => serial(pr, () => draw(pr)).then(() => {}, (error: unknown) => { log(`${pr} 的主卡没发出去：${why(error)}`) }),
    reply: (pr, card) => serial(pr, async () => {
      const message = hub.prCards.get(pr)?.message ?? await draw(pr)
      if (!message) throw new Error('还没有这个 PR 的状态，开不了主卡')
      await api.reply(message, card)
    }),
  }
}

/** PR 的通知回进这个 PR 主卡的话题；要你动手的（failure）正文开头 @你（主群群主）。 */
async function intoThread(options: FeishuChannelOptions, pr: string, text: string, tone: Tone = 'info', approval?: { head: string; request: ApprovalRequest }): Promise<void> {
  const notice = appriseNotice(text)
  const body = tone === 'failure' ? `<at id=${(await options.room()).owner}></at> ${notice.body}` : notice.body
  await options.board.reply(pr, prCard(notice.title, body, tone, approval ? { pr, head: approval.head, ...approval.request } : undefined))
}

export interface FeishuChannelOptions { hub: Hub; api: FeishuApi; room: () => Promise<Room>; board: PrBoard; alertChat?: string; fallback: Channel; log: (line: string) => void }
/**
 * 中台发送方的通道：问你的待决定发成卡片，PR 的通知回进这个 PR 主卡的话题，别的交给 `fallback`（apprise）；发不出去也交给它。
 * 告警开出来的单发到 `alertChat`；主群照样要认得出来：点按钮只认主群的群主，认不出就点了也记不下。
 */
export function feishuChannel(options: FeishuChannelOptions): Channel {
  return {
    async say(key, text, message) {
      const ticket = message && options.hub.asking(message)
      if (ticket) {
        // 长连接没连着，卡片点了回不来：断着就不去问飞书（文字版不等它的接口）；问群的工夫里断了，发之前再看一眼。
        const live = () => { if (!options.api.connected()) throw new Error('长连接没连着，点了回不来') }
        try {
          live()
          const { chat } = await options.room()
          live()
          await options.api.send(options.alertChat && options.hub.fromAlert(ticket) ? options.alertChat : chat, askCard(ticket, text))
          return key
        } catch (error) { options.log(`待决定的卡片没发出去，改发文字版：${error instanceof Error ? error.message : String(error)}`) }
      } else if (message?.pr) {
        try {
          await intoThread(options, message.pr, text, message.tone, message.approve ? { head: message.approve, request: message.approval ?? { reason: 'review-limit' } } : undefined)
          return key
        } catch (error) { options.log(`${message.pr} 的通知没发进话题，改发 apprise：${error instanceof Error ? error.message : String(error)}`) }
      }
      return options.fallback.say(key, text, message)
    },
  }
}

/**
 * 中台启动时接上飞书：没配就只用 apprise。配错了、SDK 加载不了只记一笔，待决定照旧发文字版，中台照常起来。
 */
export async function withFeishu(hub: Hub, fallback: Channel, log: (line: string) => void,
  load: () => FeishuConfig | undefined = loadFeishuConfig, connect: typeof larkApi = larkApi): Promise<Channel> {
  try {
    const app = load()
    if (!app) return fallback
    const api = await connect(app, log)
    const where = room(api, app.chat)
    api.listen(onClick(hub, where, log))
    // PR 的状态一变，主卡跟着换（报进度的不经发件箱，直接画）。
    const board = prBoard({ hub, api, room: where, log })
    hub.prChanged = pr => { void board.show(pr) }
    where().then(found => { log(`飞书：待决定的卡片发到群 ${found.chat}${app.alertChat ? `（告警开的单发到 ${app.alertChat}）` : ''}，按钮只认群主`) },
      error => { log(`飞书：${error.message}；待决定先发文字版`) })
    return feishuChannel({ hub, api, room: where, board, ...(app.alertChat ? { alertChat: app.alertChat } : {}), fallback, log })
  } catch (error) {
    log(`飞书没接上：${error instanceof Error ? error.message : String(error)}；待决定照旧发文字版`)
    return fallback
  }
}

/** 飞书要 3 秒内回话：问群主花的时间超过这个就不记了，不然飞书那边报了失败、账本里却记上了。 */
const CLICK_MS = 2_500

/**
 * 你点了卡片上的按钮：只认群主；待决定记成回答（和 bruma answer 同一条路），卡片当场改成选了什么；
 * “放行合并”记一条放行，执行方取走后在头提交上把审查标成通过。飞书要 3 秒内回话，所以这里只记下来，之后的推进留给下一轮。
 */
export function onClick(hub: Hub, where: () => Promise<Room>, log: (line: string) => void, limitMs = CLICK_MS): (click: Click) => Promise<ClickReply> {
  return async click => {
    const value = (click.action?.value ?? {}) as { attention?: unknown; option?: unknown; approve?: unknown; head?: unknown; title?: unknown; reason?: unknown; decision?: unknown; evalRef?: unknown; tests?: unknown; testId?: unknown; kind?: unknown; scenario?: unknown; expect?: unknown; failure?: unknown; test?: unknown; evidence?: unknown; evidenceFiles?: unknown; rationale?: unknown }
    const { attention, option, approve, head, title, reason, decision } = value
    const deciding = typeof approve === 'string' && typeof head === 'string'
    if (!deciding && (typeof attention !== 'string' || typeof option !== 'string')) return { toast: { type: 'error', content: '认不出这张卡片' } }
    const what = deciding ? (reason === 'evaluator-dispute' ? `处理争议 ${approve}` : `放行 ${approve}`) : `待决定 ${String(attention).slice(0, 8)}`
    let owner: string
    const started = Date.now()
    try { owner = (await where()).owner }
    catch (error) {
      log(`点了${what} 的按钮，但认不出群主：${error instanceof Error ? error.message : String(error)}`)
      return { toast: { type: 'error', content: '中台没认出群主，这次没记下，稍后再点' } }
    }
    // 按问完时实际过了多久算（中台忙的时候计时器会排在后面），记回答紧跟着这一步、中间不再等。
    const took = Date.now() - started
    if (took > limitMs) {
      log(`点了${what} 的按钮，问群主花了 ${took} 毫秒、过了飞书等的时间，这次没记`)
      return { toast: { type: 'error', content: '中台没认出群主，这次没记下，稍后再点' } }
    }
    if (click.operator?.open_id !== owner) {
      log(`有不是群主的人点了${what} 的按钮：${click.operator?.open_id ?? '（没有 open_id）'}`)
      return { toast: { type: 'warning', content: '只认群主的回答' } }
    }
    if (deciding) {
      const pickedReason = typeof reason === 'string' ? reason : 'review-limit'
      const pickedDecision = typeof decision === 'string' ? decision : 'approve'
      const allowed: Record<ApprovalReason, ApprovalDecision[]> = { 'review-limit': ['approve'], 'evaluator-dispute': ['invalid', 'counterexample', 'uphold'], 'high-risk': ['confirm'] }
      if (!allowed[pickedReason as ApprovalReason]?.includes(pickedDecision as ApprovalDecision)) return { toast: { type: 'error', content: '认不出这项处理' } }
      const approval = { pr: approve, head, reason: pickedReason as ApprovalReason, decision: pickedDecision as ApprovalDecision, at: new Date().toISOString(),
        ...(typeof value.evalRef === 'string' ? { evalRef: value.evalRef } : {}), ...(typeof value.testId === 'string' ? { testId: value.testId } : {}), ...(typeof value.kind === 'string' ? { kind: value.kind } : {}),
        ...(typeof value.scenario === 'string' ? { scenario: value.scenario } : {}), ...(typeof value.expect === 'string' ? { expect: value.expect } : {}), ...(typeof value.failure === 'string' ? { failure: value.failure } : {}), ...(typeof value.test === 'string' ? { test: value.test } : {}),
        ...(typeof value.evidence === 'string' ? { evidence: value.evidence } : {}), ...(value.evidenceFiles && typeof value.evidenceFiles === 'object' ? { evidenceFiles: value.evidenceFiles as Record<string, string> } : {}), ...(typeof value.rationale === 'string' ? { rationale: value.rationale } : {}) }
      if (pickedReason === 'evaluator-dispute' && !approval.testId && Array.isArray(value.tests)) {
        const tests = value.tests.filter(test => !!test && typeof test === 'object').map(test => test as Record<string, unknown>)
        for (const test of tests) {
          if (typeof test.testId !== 'string') continue
          hub.approvals.save({ ...approval, testId: test.testId, ...(typeof test.kind === 'string' ? { kind: test.kind } : {}), ...(typeof test.scenario === 'string' ? { scenario: test.scenario } : {}), ...(typeof test.expect === 'string' ? { expect: test.expect } : {}), ...(typeof test.failure === 'string' ? { failure: test.failure } : {}) })
        }
      } else hub.approvals.save(approval)
      if (pickedReason === 'review-limit' && pickedDecision === 'approve') {
        return { toast: { type: 'success', content: '已放行：交付下一轮合并、发布' }, card: { type: 'raw', data: approvedCard(typeof title === 'string' ? title : approve, { pr: approve, head }) } }
      }
      const disposition = pickedDecision === 'invalid' ? '已判定 evaluator 测试无效' : pickedDecision === 'counterexample' ? '已记录为 evaluator 反例'
        : pickedDecision === 'uphold' ? '已维持 evaluator 测试，交作者修复' : pickedDecision === 'confirm' ? '已确认高风险变更' : `已放行头提交 ${head.slice(0, 7)}，交付下一轮照常合并、发布`
      const decided = hub.approvals.list().filter(item => item.pr === approve && item.head === head && item.reason === pickedReason && item.evalRef === value.evalRef && item.decision).map(item => item.testId)
      const remaining = pickedReason === 'evaluator-dispute' && Array.isArray(value.tests)
        ? (value.tests as Record<string, unknown>[]).filter(test => !decided.includes(String(test.testId)))
        : []
      const remainingTests = remaining.flatMap(test => ['testId', 'kind', 'scenario', 'expect', 'failure'].every(key => typeof test[key] === 'string')
        ? [{ testId: test.testId as string, kind: test.kind as string, scenario: test.scenario as string, expect: test.expect as string, failure: test.failure as string }] : [])
      const resolved = remainingTests.length ? prCard(typeof title === 'string' ? title : approve, `${disposition}。其余测试仍待裁决。`, 'failure', { pr: approve, head, reason: 'evaluator-dispute', evalRef: typeof value.evalRef === 'string' ? value.evalRef : undefined, tests: remainingTests, evidence: typeof value.evidence === 'string' ? value.evidence : undefined, evidenceFiles: value.evidenceFiles && typeof value.evidenceFiles === 'object' ? value.evidenceFiles as Record<string, string> : undefined })
        : prCard(typeof title === 'string' ? title : approve, disposition, 'success')
      return { toast: { type: 'success', content: '已记下处理决定' }, card: { type: 'raw', data: resolved } }
    }
    if (typeof attention !== 'string' || typeof option !== 'string') return { toast: { type: 'error', content: '认不出这张卡片' } }
    try {
      const ticket = hub.answer(attention, option, { id: `feishu-${randomUUID()}`, conversation: 'feishu', text: option, at: new Date().toISOString() })
      return { toast: { type: 'success', content: `已选：${option}` }, card: { type: 'raw', data: doneCard(ticket, option, '在飞书上点选的。') } }
    } catch (error) {
      if (error instanceof UserError && error.code === 'alreadyAnswered') {
        const ticket = hub.repo.tickets.list().find(item => item.attention?.id === attention)
        const chosen = error.values.option ?? ''
        return { toast: { type: 'info', content: `这条已经选过：${chosen}` }, ...(ticket ? { card: { type: 'raw' as const, data: doneCard(ticket, chosen, '这条之前已经答过（或到点按默认继续了），这次没改。') } } : {}) }
      }
      if (error instanceof UserError && error.code === 'unknownAttention') return { toast: { type: 'warning', content: '这条待决定已经结束了' } }
      log(`记待决定 ${attention.slice(0, 8)} 的回答出错：${error instanceof Error ? error.message : String(error)}`)
      return { toast: { type: 'error', content: error instanceof UserError ? error.message : '中台出错了，这次没记下' } }
    }
  }
}
