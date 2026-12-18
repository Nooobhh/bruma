/** 飞书应用机器人：用假的飞书接口，不连真的飞书。待决定由真的中台（内存账本）走接口造出来。 */
import { afterEach, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { key, type OutboundMessage } from '../../server/core/index.ts'
import { ROUTER, SOURCES } from './alert-sources.ts'
import { appriseNotice } from '../../server/hub/apprise-channel.ts'
import { fixedJudge } from '../../server/hub/config.ts'
import { SUMMARY_MAX, askCard, feishuChannel, loadFeishuConfig, mainCard, onClick, prBoard, prCard, room, summaryCard, withFeishu, type Card, type FeishuApi, type FeishuChannelOptions } from '../../server/hub/feishu.ts'
import { Hub } from '../../server/hub/hub.ts'
import { startServer, type Running } from '../../server/hub/server.ts'
import type { Channel } from '../../server/hub/sender.ts'
import type { HubMessage } from '../../server/hub/notice.ts'
import type { Tone } from '../../shared/notice.ts'

let running: Running | undefined
afterEach(async () => { await running?.close(); running = undefined })

/** 一张卡在待决定上的单：执行方领活、开工、报 blocked 带选项；推进一步后待决定的通知排进发件箱。 */
async function blocked(options = ['要', '不要'], fallback?: string, question = '要英文资料吗') {
  const hub = new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: fixedJudge({ project: null, mode: 'headless' }) })
  running = await startServer(hub, { port: 0, tickMs: 60_000 })
  const call = async (path: string, body: unknown) => (await fetch(`http://127.0.0.1:${running!.port}${path}`, { method: 'POST', body: JSON.stringify(body) })).json() as Promise<any>
  const { ticket } = await call('/requests', { id: 'm1', text: '整理一份资料' })
  await call('/jobs/claim', { worker: 'w' })
  await call(`/tickets/${ticket.id}/started`, {})
  await call(`/tickets/${ticket.id}/report`, { state: 'blocked', summary: '范围没定', question, options, ...(fallback ? { fallback } : {}) })
  await hub.tick()
  const message = hub.outbox.pending().find(item => item.ticketId === ticket.id)!
  return { hub, message, attention: hub.repo.tickets.get(ticket.id)!.attention! }
}

/** 告警开出来的单卡在待决定上：放开这个告警项开单，拉进告警、开单，报 blocked 带选项。 */
async function alertBlocked() {
  const event = { source: ROUTER, item: 'fault_unclassified', status: 'firing' as const, at: '2026-12-12T02:00:00.000Z', subjects: ['x'], title: '上游报错没归上类：502', body: '正文', level: 'P1' }
  const hub = new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: async () => { throw new Error('告警不该问判断器') },
    alertSources: SOURCES, alertTickets: ['fault_unclassified'], alerts: async () => [event] })
  await hub.pull()
  await hub.tick()
  const ticket = hub.repo.tickets.list()[0]!
  hub.engine.report(ticket.id, { state: 'blocked', summary: '要归类', question: '归成哪类', options: ['key_invalid', 'rejected'] })
  await hub.tick()
  return { hub, message: hub.outbox.pending().find(item => hub.asking(item))! }
}

/**
 * 假的飞书：记下发过的卡片（消息编号 om_1、om_2…）、回进话题的、改过的；`fail` 让发卡片、列群出错，`replyFail`、`updateFail` 只让回话题、改卡片出错，`connected` 是长连接连没连着；`chats` 可以当场改（比如换群主）。
 * `lookup` 是列群时要等多久、等的工夫里发生什么（比如长连接断了）。
 */
function fakeFeishu(chats = [{ id: 'oc_1', name: 'bruma', owner: 'ou_owner' }]) {
  const sent: { chat: string; card: Card }[] = [], replies: { message: string; card: Card }[] = [], updates: { message: string; card: Card }[] = []
  const state = { fail: false, replyFail: false, updateFail: false, connected: true, lookup: { ms: 0, then: () => {} } }
  const api: FeishuApi = {
    async chats() {
      await new Promise(resolve => { setTimeout(resolve, state.lookup.ms) })
      state.lookup.then()
      if (state.fail) throw new Error('飞书列群失败：99991663 token 无效')
      return chats
    },
    async send(chat, card) { if (state.fail) throw new Error('飞书发卡片失败：230002 机器人不在群里'); sent.push({ chat, card }); return `om_${sent.length}` },
    async reply(message, card) { if (state.fail || state.replyFail) throw new Error('飞书回话题失败：230011 消息已撤回'); replies.push({ message, card }) },
    async update(message, card) { if (state.fail || state.updateFail) throw new Error('飞书改卡片失败：230031 超过可编辑时间'); updates.push({ message, card }) },
    listen() {},
    connected: () => state.connected,
  }
  return { api, sent, replies, updates, state, chats }
}
const fallbackChannel = () => {
  const said: string[] = []
  const channel: Channel = { async say(key, text) { said.push(text); return key } }
  return { channel, said }
}
/** 飞书通道，PR 主卡用同一个假飞书。 */
const feishuOf = (options: Omit<FeishuChannelOptions, 'board'>) => feishuChannel({ ...options, board: prBoard(options) })
const buttons = (card: Card) => ((card.elements as any[]).find(element => element.tag === 'action')?.actions ?? []) as any[]

describe('认出问你的待决定', () => {
  it('头一次问和之后的提醒都认；答过的、别的通知不认', async () => {
    const { hub, message, attention } = await blocked()
    expect(hub.asking(message)?.attention?.id).toBe(attention.id)
    expect(hub.asking({ ...message, id: key('reminder', attention.id, '0') })).toBeDefined()
    expect(hub.asking({ ...message, id: key('result', message.ticketId!) })).toBeUndefined()
    expect(hub.asking({ ...message, ticketId: undefined })).toBeUndefined()
    hub.answer(attention.id, '要', { id: 'a1', conversation: 'main', text: '要', at: new Date().toISOString() })
    expect(hub.asking(message)).toBeUndefined()
  })
})

describe('卡片', () => {
  it('标题取通知第一行，正文是通知其余部分（去掉给 Alma 的注释）；选项变成按钮，带待决定编号，推荐的高亮', async () => {
    const { hub, message, attention } = await blocked(['要', '不要'], '不要')
    const card = askCard(hub.asking(message)!, message.text)
    expect(card.header).toMatchObject({ template: 'orange', title: { content: '需要你决定（整理一份资料）' } })
    const content = (card.elements as any[])[0].text.content as string
    expect(content).toContain('要英文资料吗')
    expect(content).toContain(`编号 ${attention.id.slice(0, 8)}`)
    expect(content).not.toContain('给 Alma')
    expect(buttons(card).map(button => [button.text.content, button.type, button.value])).toEqual([
      ['要', 'default', { attention: attention.id, option: '要' }], ['不要', 'primary', { attention: attention.id, option: '不要' }]])
  })
  it('卡片不丢通知原文：问题里有和选项同名的行、和选项列表一模一样的段落，正文都原样留着', async () => {
    for (const question of ['下面这步会清空现有数据：\n- 重新部署', '会清空现有数据的操作：\n\n- 重新部署\n- 重建实例']) {
      const { hub, message } = await blocked(['重新部署', '重建实例'], undefined, question)
      const content = (askCard(hub.asking(message)!, message.text).elements as any[])[0].text.content as string
      expect(content).toBe(appriseNotice(message.text).body)
      await running?.close(); running = undefined
    }
  })
  it('按钮上的字太长就截断，回传的还是完整的选项', async () => {
    const long = '先'.repeat(120)
    const { hub, message } = await blocked([long, '算了'])
    const [first] = buttons(askCard(hub.asking(message)!, message.text))
    expect([first.text.content.length, first.value.option]).toEqual([100, long])
  })
})

describe('通道', () => {
  it('问你的待决定发成卡片进群，别的交给 apprise', async () => {
    const { hub, message } = await blocked()
    const feishu = fakeFeishu(), apprise = fallbackChannel()
    const channel = feishuOf({ hub, api: feishu.api, room: room(feishu.api), fallback: apprise.channel, log: () => {} })
    expect(await channel.say('k1', message.text, message)).toBe('k1')
    expect(feishu.sent.map(item => item.chat)).toEqual(['oc_1'])
    const other: OutboundMessage = { id: 'n1', kind: 'reply', text: '**已上线**（x）', channel: message.channel }
    await channel.say('k2', other.text, other)
    expect([feishu.sent.length, apprise.said]).toEqual([1, ['**已上线**（x）']])
  })
  it('告警开出来的单发到告警群，别的单还发主群；没写告警群都发主群', async () => {
    const alert = await alertBlocked(), plain = await blocked()
    const feishu = fakeFeishu(), apprise = fallbackChannel()
    const channel = (hub: Hub, alertChat?: string) =>
      feishuOf({ hub, api: feishu.api, room: room(feishu.api), ...(alertChat ? { alertChat } : {}), fallback: apprise.channel, log: () => {} })
    await channel(alert.hub, 'oc_alert').say('a1', alert.message.text, alert.message)
    await channel(plain.hub, 'oc_alert').say('p1', plain.message.text, plain.message)
    await channel(alert.hub).say('a2', alert.message.text, alert.message)
    expect([feishu.sent.map(item => item.chat), apprise.said]).toEqual([['oc_alert', 'oc_1', 'oc_1'], []])
  })
  it('卡片发不出去：改发文字版，记一笔', async () => {
    const { hub, message } = await blocked()
    const feishu = fakeFeishu(), apprise = fallbackChannel(), log: string[] = []
    feishu.state.fail = true
    const channel = feishuOf({ hub, api: feishu.api, room: room(feishu.api), fallback: apprise.channel, log: line => { log.push(line) } })
    await channel.say('k1', message.text, message)
    expect(apprise.said).toEqual([message.text])
    expect(log).toEqual([expect.stringContaining('改发文字版')])
  })
  it('长连接断着：不去问飞书，文字版马上发出去，不等飞书的接口', async () => {
    const { hub, message } = await blocked()
    const feishu = fakeFeishu(), apprise = fallbackChannel()
    feishu.state.connected = false
    feishu.state.lookup.ms = 2_000
    const channel = feishuOf({ hub, api: feishu.api, room: room(feishu.api), fallback: apprise.channel, log: () => {} })
    const said = await Promise.race([channel.say('k1', message.text, message), new Promise(resolve => { setTimeout(() => resolve('还在等飞书'), 300) })])
    expect([said, apprise.said]).toEqual(['k1', [message.text]])
  })
  it('长连接没连着：点了回不来，不发卡片、改发文字版；问群的工夫里断了也算', async () => {
    const { hub, message } = await blocked()
    for (const drop of [(feishu: ReturnType<typeof fakeFeishu>) => { feishu.state.connected = false },
      (feishu: ReturnType<typeof fakeFeishu>) => { feishu.state.lookup.then = () => { feishu.state.connected = false } }]) {
      const feishu = fakeFeishu(), apprise = fallbackChannel(), log: string[] = []
      drop(feishu)
      const channel = feishuOf({ hub, api: feishu.api, room: room(feishu.api), fallback: apprise.channel, log: line => { log.push(line) } })
      await channel.say('k1', message.text, message)
      expect([feishu.sent.length, apprise.said]).toEqual([0, [message.text]])
      expect(log).toEqual([expect.stringContaining('长连接没连着')])
    }
  })
})

describe('PR 主卡和话题', () => {
  const hub = () => new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: fixedJudge({ project: null, mode: 'headless' }), now: () => '2026-12-12T10:05:00.000Z' })
  const notice = (id: string, text: string, pr: string, tone?: Tone): HubMessage =>
    ({ id, kind: 'reply', channel: { source: 'alma', thread: 'main', address: {} }, text, pr, ...(tone ? { tone } : {}) })
  const look = (card: Card) => ({ color: (card.header as any).template, title: (card.header as any).title.content, body: (card.elements as any[])[0].text.content })
  const state = (status: string) => ({ project: 'app', title: 'feat: add a switch', url: 'https://github.com/owner/app/pull/7', branch: 'feat/switch', status, summary: '## 改了什么\n\n加了个开关' })
  const returned = notice('n1', '【app #7】**PR 审查没过，已转成草稿**（加开关）\n\n意见：少了测试', 'owner/app#7', 'warning')
  const stuck = notice('n2', '【app #7】**PR 审查 3 轮还没通过**（加开关）\n\nhttps://github.com/owner/app/pull/7', 'owner/app#7', 'failure')
  const live = notice('n3', '【app #7】**已上线**（加开关）\n\n已合并：https://github.com/owner/app/pull/7', 'owner/app#7', 'success')
  /** 中台、假飞书、PR 主卡和通道接好，状态一变主卡跟着画；`settled` 等画完。 */
  const wired = () => {
    const h = hub(), feishu = fakeFeishu(), apprise = fallbackChannel(), log: string[] = [], drawn: Promise<void>[] = []
    const options = { hub: h, api: feishu.api, room: room(feishu.api), fallback: apprise.channel, log: (line: string) => { log.push(line) } }
    const board = prBoard(options)
    h.prChanged = pr => { drawn.push(board.show(pr)) }
    return { h, feishu, apprise, log, board, channel: feishuChannel({ ...options, board }), settled: () => Promise.all(drawn) }
  }

  it('主卡：标题是项目、编号和到哪一步了，颜色跟着状态；正文只有 PR 标题、分支、北京时间和链接', () => {
    expect(look(mainCard('owner/app#7', { ...state('交付中：审查第 2 轮'), at: '2026-12-12T10:05:00.000Z' }))).toEqual({ color: 'blue', title: '【app #7】交付中：审查第 2 轮',
      body: '**feat: add a switch**\n分支 feat/switch · 12-12 18:05 更新\n[打开 PR](https://github.com/owner/app/pull/7)' })
    expect(look(mainCard('owner/app#7', { ...state('已关闭，没合并'), tone: 'muted' })).color).toBe('grey')
    const { branch: _, ...bare } = state('已上线')
    expect(look(mainCard('owner/app#7', { ...bare, tone: 'success' }))).toMatchObject({ color: 'green', body: '**feat: add a switch**\n[打开 PR](https://github.com/owner/app/pull/7)' })
  })
  it('这次合并的内容：PR 说明，标题行改加粗、反引号和注释去掉；太长截断；没写说明也说一声', () => {
    expect(look(summaryCard({ url: 'u', summary: '## 改了什么\n\n- 加了 `--fast`<!-- 给 agent 的 -->\n# 测试\nnpm test' }))).toEqual({ color: 'grey', title: '这次合并的内容',
      body: '**改了什么**\n\n- 加了 --fast\n**测试**\nnpm test\n\n[打开 PR](u)' })
    expect(look(summaryCard({ url: 'u', summary: '字'.repeat(SUMMARY_MAX + 1) })).body).toBe(`${'字'.repeat(SUMMARY_MAX)}…\n\n（太长了，后面的看 PR）\n\n[打开 PR](u)`)
    expect(look(summaryCard({ url: 'u' })).body).toBe('PR 没写说明。\n\n[打开 PR](u)')
  })
  it('状态一变主卡跟着换：头一回发进主群、这次合并的内容回进话题；之后整张换掉，话题不动；状态没变不动', async () => {
    const { h, feishu, settled } = wired()
    h.trackPr('owner/app#7', state('交付中：检查'), 'info')
    await settled()
    expect(feishu.sent.map(item => [item.chat, look(item.card).title])).toEqual([['oc_1', '【app #7】交付中：检查']])
    expect(feishu.replies.map(item => [item.message, look(item.card)])).toEqual([['om_1', { color: 'grey', title: '这次合并的内容', body: '**改了什么**\n\n加了个开关\n\n[打开 PR](https://github.com/owner/app/pull/7)' }]])
    h.trackPr('owner/app#7', state('交付中：审查第 1 轮'), 'info')
    h.trackPr('owner/app#7', state('交付中：审查第 1 轮'), 'info')
    await settled()
    expect([feishu.sent.length, feishu.replies.length, feishu.updates.map(item => [item.message, look(item.card).title])]).toEqual([1, 1, [['om_1', '【app #7】交付中：审查第 1 轮']]])
    expect(h.prCards.get('owner/app#7')).toMatchObject({ message: 'om_1', status: '交付中：审查第 1 轮', tone: 'info', at: '2026-12-12T10:05:00.000Z' })
  })
  it('通知回进主卡的话题，要你动手的 @群主；报状态和通知同时到也只开一张主卡，主卡先画、通知后回', async () => {
    const { h, feishu, apprise, channel, settled } = wired()
    h.trackPr('owner/app#7', state('PR 审查没过，已转成草稿'), 'warning')
    expect(await channel.say('k1', returned.text, returned)).toBe('k1')
    await settled()
    h.trackPr('owner/app#7', state('PR 审查 3 轮还没通过'), 'failure')
    await channel.say('k2', stuck.text, stuck)
    // PR 卡片没有按钮要点回来（放行的除外），长连接断着也照发。
    feishu.state.connected = false
    h.trackPr('owner/app#7', state('已上线'), 'success')
    await channel.say('k3', live.text, live)
    await settled()
    expect([feishu.sent.length, look(feishu.sent[0]!.card)]).toEqual([1, { color: 'orange', title: '【app #7】PR 审查没过，已转成草稿', body: expect.stringContaining('**feat: add a switch**') }])
    expect(feishu.replies.map(item => [item.message, look(item.card)])).toEqual([
      ['om_1', expect.objectContaining({ title: '这次合并的内容' })],
      ['om_1', { color: 'orange', title: '【app #7】PR 审查没过，已转成草稿（加开关）', body: '意见：少了测试' }],
      ['om_1', { color: 'red', title: '【app #7】PR 审查 3 轮还没通过（加开关）', body: '<at id=ou_owner></at> https://github.com/owner/app/pull/7' }],
      ['om_1', { color: 'green', title: '【app #7】已上线（加开关）', body: '已合并：https://github.com/owner/app/pull/7' }]])
    expect(feishu.updates.map(item => look(item.card).title)).toEqual(['【app #7】PR 审查 3 轮还没通过', '【app #7】已上线'])
    expect(apprise.said).toEqual([])
  })
  it('等你放行的带“放行合并”按钮，值里是 PR、头提交和标题；主卡上不带按钮', async () => {
    const { h, feishu, channel, settled } = wired(), head = 'a'.repeat(40)
    h.trackPr('owner/app#7', state('PR 审查 3 轮还没通过'), 'failure')
    await channel.say('k2', stuck.text, { ...stuck, approve: head })
    await settled()
    expect(buttons(feishu.replies[1]!.card)).toEqual([{ tag: 'button', type: 'primary', text: { tag: 'plain_text', content: '放行合并' },
      value: { approve: 'owner/app#7', head, reason: 'review-limit', decision: 'approve', title: '【app #7】PR 审查 3 轮还没通过（加开关）' } }])
    expect(buttons(feishu.sent[0]!.card)).toEqual([])
  })
  it('还没有状态的 PR 的通知（改版前的执行方发的）改发 apprise；改版前开的主卡接着往它的话题里回，没新状态不重画', async () => {
    const { h, feishu, apprise, log, channel } = wired()
    await channel.say('k1', returned.text, returned)
    expect([feishu.sent.length, apprise.said, log]).toEqual([0, [returned.text], [expect.stringContaining('owner/app#7 的通知没发进话题，改发 apprise：还没有这个 PR 的状态')]])
    h.prCards.save('owner/app#8', { message: 'om_old' })
    await channel.say('k2', live.text, { ...live, pr: 'owner/app#8' })
    expect([feishu.sent.length, feishu.updates.length, feishu.replies.map(item => item.message)]).toEqual([0, 0, ['om_old']])
  })
  it('发不进话题改发 apprise；主卡改不了、这次合并的内容没回成都只记一笔，主卡和通知照常', async () => {
    const { h, feishu, apprise, log, channel, settled } = wired()
    feishu.state.replyFail = true
    h.trackPr('owner/app#7', state('PR 审查没过，已转成草稿'), 'warning')
    await channel.say('k1', returned.text, returned)
    await settled()
    expect([feishu.sent.length, h.prCards.get('owner/app#7')?.message, apprise.said]).toEqual([1, 'om_1', [returned.text]])
    expect(log).toEqual([expect.stringContaining('owner/app#7 这次合并的内容没回进话题'), expect.stringContaining('owner/app#7 的通知没发进话题，改发 apprise')])
    Object.assign(feishu.state, { replyFail: false, updateFail: true })
    h.trackPr('owner/app#7', state('已上线'), 'success')
    await channel.say('k3', live.text, live)
    await settled()
    expect([feishu.replies.length, apprise.said.length, log.at(-1)]).toEqual([1, 1, expect.stringContaining('owner/app#7 的主卡没改成')])
    feishu.state.fail = true
    h.trackPr('owner/app#9', { ...state('交付中：检查'), url: 'x' }, 'info')
    await settled()
    expect([h.prCards.get('owner/app#9')?.message, log.at(-1)]).toEqual([undefined, expect.stringContaining('owner/app#9 的主卡没发出去')])
  })
})

describe('认群和群主', () => {
  it('只在一个群里就用它；每次都问飞书，群主换了人马上按新的认', async () => {
    const feishu = fakeFeishu()
    const where = room(feishu.api)
    expect(await where()).toEqual({ chat: 'oc_1', owner: 'ou_owner' })
    feishu.chats[0]!.owner = 'ou_new'
    expect(await where()).toEqual({ chat: 'oc_1', owner: 'ou_new' })
  })
  it('在几个群里：没写 FEISHU_CHAT 就说清有哪些；写了用那个；还没进群也说清', async () => {
    const two = fakeFeishu([{ id: 'oc_1', name: 'bruma', owner: 'ou_owner' }, { id: 'oc_2', name: '别的群', owner: 'ou_x' }])
    await expect(room(two.api)()).rejects.toThrow('在 feishu.env 写 FEISHU_CHAT')
    expect(await room(two.api, 'oc_2')()).toEqual({ chat: 'oc_2', owner: 'ou_x' })
    await expect(room(fakeFeishu([]).api)()).rejects.toThrow('机器人还没进群')
  })
})

describe('点按钮', () => {
  it('群主点的：记成回答，卡片当场换成已选、按钮去掉；再点一次说已经选过', async () => {
    const { hub, attention } = await blocked()
    const click = onClick(hub, room(fakeFeishu().api), () => {})
    const reply = await click({ operator: { open_id: 'ou_owner' }, action: { value: { attention: attention.id, option: '不要' } } })
    expect(reply.toast).toEqual({ type: 'success', content: '已选：不要' })
    expect(reply.card?.data.header).toMatchObject({ template: 'green', title: { content: '已选：不要（整理一份资料）' } })
    expect(buttons(reply.card!.data)).toEqual([])
    expect(hub.repo.tickets.list()[0]!.attention!.answer?.option).toBe('不要')
    const again = await click({ operator: { open_id: 'ou_owner' }, action: { value: { attention: attention.id, option: '要' } } })
    expect(again.toast).toEqual({ type: 'info', content: '这条已经选过：不要' })
    expect(hub.repo.tickets.list()[0]!.attention!.answer?.option).toBe('不要')
  })
  it('不是群主点的、认不出卡片、认不出群主：都不记', async () => {
    const { hub, attention } = await blocked()
    const log: string[] = []
    const feishu = fakeFeishu()
    const click = onClick(hub, room(feishu.api), line => { log.push(line) })
    expect((await click({ operator: { open_id: 'ou_other' }, action: { value: { attention: attention.id, option: '要' } } })).toast.type).toBe('warning')
    expect((await click({ operator: { open_id: 'ou_owner' }, action: { value: '要' } })).toast.type).toBe('error')
    feishu.state.fail = true
    const lost = onClick(hub, room(feishu.api), () => {})
    expect((await lost({ operator: { open_id: 'ou_owner' }, action: { value: { attention: attention.id, option: '要' } } })).toast.type).toBe('error')
    expect(hub.repo.tickets.list()[0]!.attention!.answer).toBeUndefined()
    expect(log).toEqual([expect.stringContaining('ou_other')])
  })
  it('群主换了人：旧群主点的不认，新群主点的认', async () => {
    const { hub, attention } = await blocked()
    const feishu = fakeFeishu()
    const click = onClick(hub, room(feishu.api), () => {})
    feishu.chats[0]!.owner = 'ou_new'
    expect((await click({ operator: { open_id: 'ou_owner' }, action: { value: { attention: attention.id, option: '要' } } })).toast.type).toBe('warning')
    expect((await click({ operator: { open_id: 'ou_new' }, action: { value: { attention: attention.id, option: '要' } } })).toast.type).toBe('success')
  })
  it('问群主超过时限（飞书只等 3 秒）：这次不记，回给你的和账本对得上；中台忙、计时器排在后面时也一样', async () => {
    const busy = () => { const until = Date.now() + 200; while (Date.now() < until) { /* 中台在忙别的 */ } }
    for (const slow of [{ ms: 300, then: () => {} }, { ms: 0, then: busy }]) {
      const { hub, attention } = await blocked()
      const feishu = fakeFeishu()
      feishu.state.lookup = slow
      const click = onClick(hub, room(feishu.api), () => {}, 100)
      expect((await click({ operator: { open_id: 'ou_owner' }, action: { value: { attention: attention.id, option: '要' } } })).toast.type).toBe('error')
      await new Promise(resolve => { setTimeout(resolve, 400) })
      expect(hub.repo.tickets.list()[0]!.attention!.answer).toBeUndefined()
      await running?.close(); running = undefined
    }
  })
  it('点“放行合并”：群主点的记一条放行，卡片换成已放行、按钮去掉；不是群主点的不记', async () => {
    const h = new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: fixedJudge({ project: null, mode: 'headless' }) })
    const log: string[] = [], head = 'a'.repeat(40)
    const click = onClick(h, room(fakeFeishu().api), line => { log.push(line) })
    const value = { approve: 'owner/app#7', head, title: '【app #7】PR 审查 3 轮还没通过（加开关）' }
    expect((await click({ operator: { open_id: 'ou_other' }, action: { value } })).toast.type).toBe('warning')
    expect(h.approvals.list()).toEqual([])
    const reply = await click({ operator: { open_id: 'ou_owner' }, action: { value } })
    expect(reply.toast).toEqual({ type: 'success', content: '已放行：交付下一轮合并、发布' })
    expect(reply.card?.data.header).toMatchObject({ title: { content: value.title } })
    expect(buttons(reply.card!.data)).toEqual([])
    expect((reply.card!.data.elements as any[])[0].text.content).toBe('已放行头提交 aaaaaaa：交付下一轮照常合并、发布，上线后在这个话题里说。https://github.com/owner/app/pull/7')
    expect(h.approvals.list()).toEqual([{ pr: 'owner/app#7', head, reason: 'review-limit', decision: 'approve', at: expect.any(String) }])
    expect(log).toEqual([expect.stringContaining('有不是群主的人点了放行 owner/app#7 的按钮')])
  })
  it('争议卡片提供三种显式裁决，普通 approve 点击不会把它转成争议裁决', async () => {
    const h = new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: fixedJudge({ project: null, mode: 'headless' }) })
    const head = 'b'.repeat(40)
    const card = prCard('Evaluator dispute', 'case-1 disputed', 'failure', { pr: 'owner/app#7', head, reason: 'evaluator-dispute', testId: 'case-1', test: 'assert.equal(2, 3)', evidence: 'latest main also fails' })
    expect(buttons(card).map(button => button.value.decision)).toEqual(['invalid', 'counterexample', 'uphold'])
    const click = onClick(h, room(fakeFeishu().api), () => {})
    const value = buttons(card)[1]!.value
    await click({ operator: { open_id: 'ou_owner' }, action: { value } })
    expect(h.approvals.list()).toEqual([expect.objectContaining({ reason: 'evaluator-dispute', decision: 'counterexample', testId: 'case-1', test: 'assert.equal(2, 3)', evidence: 'latest main also fails' })])
    expect(h.approvals.counterexamples()).toHaveLength(1)
    await click({ operator: { open_id: 'ou_owner' }, action: { value: { approve: 'owner/app#8', head } } })
    expect(h.approvals.list()).toHaveLength(2)
    expect(h.approvals.list().find(item => item.pr === 'owner/app#8')).toMatchObject({ reason: 'review-limit', decision: 'approve' })
  })
  it('同一争议卡片的每条 evaluator 测试都独立裁决并保存同一组引用资料', async () => {
    const h = new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: fixedJudge({ project: null, mode: 'headless' }) })
    const card = prCard('Evaluator dispute', '两个测试需要决定', 'failure', { pr: 'owner/app#7', head: 'd'.repeat(40), reason: 'evaluator-dispute', evalRef: 'refs/bruma/eval/7',
      tests: [{ testId: 'case-1', kind: 'acceptance', scenario: 'valid setup', expect: 'returns 200', failure: 'expected 200, got 500' }, { testId: 'case-2', kind: 'suspicion', scenario: 'setup absent', expect: 'no crash', failure: 'expected no crash' }], evidence: 'PR run and main run attached' })
    const actions = buttons(card)
    expect(actions).toHaveLength(6)
    const click = onClick(h, room(fakeFeishu().api), () => {})
    for (const action of [actions[0], actions[5]]) await click({ operator: { open_id: 'ou_owner' }, action: { value: action!.value } })
    expect(h.approvals.list().map(item => [item.testId, item.decision, item.evalRef, item.evidence])).toEqual([
      ['case-1', 'invalid', 'refs/bruma/eval/7', 'PR run and main run attached'], ['case-2', 'uphold', 'refs/bruma/eval/7', 'PR run and main run attached']])
    const firstResponse = await click({ operator: { open_id: 'ou_owner' }, action: { value: actions[0]!.value } })
    expect(firstResponse.card?.data.elements).toHaveLength(1)
  })
  it('单已经结束了：告诉你这条结束了', async () => {
    const { hub } = await blocked()
    const click = onClick(hub, room(fakeFeishu().api), () => {})
    expect((await click({ operator: { open_id: 'ou_owner' }, action: { value: { attention: 'nope', option: '要' } } })).toast).toEqual({ type: 'warning', content: '这条待决定已经结束了' })
  })
})

describe('中台启动时接飞书', () => {
  const hub = () => new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: fixedJudge({ project: null, mode: 'headless' }) })
  it('没配就只用 apprise；配错了、SDK 加载不了只记一笔，照旧用 apprise，不让中台起不来', async () => {
    const apprise = fallbackChannel().channel, log: string[] = []
    expect(await withFeishu(hub(), apprise, line => { log.push(line) }, () => undefined)).toBe(apprise)
    expect(await withFeishu(hub(), apprise, line => { log.push(line) }, () => loadFeishuConfig({ FEISHU_APP_ID: 'cli_x' }, join(tmpdir(), 'bruma-no-such-feishu.env')))).toBe(apprise)
    expect(await withFeishu(hub(), apprise, line => { log.push(line) }, () => ({ appId: 'cli_x', appSecret: 's' }), async () => { throw new Error('Cannot find package') })).toBe(apprise)
    expect(log).toEqual([expect.stringContaining('要一起给'), expect.stringContaining('Cannot find package')])
  })
  it('配好了：连上长连接收点击，待决定交给飞书通道，PR 的状态一变主卡跟着画', async () => {
    const feishu = fakeFeishu(), apprise = fallbackChannel().channel
    let listening = false
    const h = hub()
    const channel = await withFeishu(h, apprise, () => {}, () => ({ appId: 'cli_x', appSecret: 's' }), async () => ({ ...feishu.api, listen() { listening = true } }))
    expect([channel === apprise, listening]).toEqual([false, true])
    // PR 的状态一变，主卡跟着画。
    h.trackPr('owner/app#7', { project: 'app', title: 't', url: 'u', status: '交付中：检查' }, 'info')
    await new Promise(resolve => { setTimeout(resolve, 20) })
    expect(feishu.sent.map(item => (item.card.header as any).title.content)).toEqual(['【app #7】交付中：检查'])
  })
})

describe('配置', () => {
  const missing = join(tmpdir(), 'bruma-no-such-feishu.env')
  it('都没有是没接飞书；只给一半报错；FEISHU_CHAT 可以不写', () => {
    expect(loadFeishuConfig({}, missing)).toBeUndefined()
    expect(() => loadFeishuConfig({ FEISHU_APP_ID: 'cli_x' }, missing)).toThrow('要一起给')
    expect(loadFeishuConfig({ FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 's' }, missing)).toEqual({ appId: 'cli_x', appSecret: 's' })
    expect(loadFeishuConfig({ FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 's', FEISHU_CHAT: 'oc_1' }, missing)).toMatchObject({ chat: 'oc_1' })
  })
  it('告警群 FEISHU_ALERT_CHAT 可以不写', () => {
    expect(loadFeishuConfig({ FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 's', FEISHU_CHAT: 'oc_1', FEISHU_ALERT_CHAT: 'oc_2' }, missing)).toEqual({ appId: 'cli_x', appSecret: 's', chat: 'oc_1', alertChat: 'oc_2' })
  })
})
