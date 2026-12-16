/** 发送方和通往 Alma 的通道：用假的 Alma，不真的发消息。 */
import { describe, expect, it } from 'vitest'
import type { OutboundMessage } from '../../server/core/index.ts'
import { RELAY_PROMPT, almaChannel, type AlmaChannel } from '../../server/hub/alma-channel.ts'
import { appriseChannel, appriseNotice } from '../../server/hub/apprise-channel.ts'
import { tag } from '../../shared/notice.ts'
import { MemoryOutbox } from '../../server/hub/outbox.ts'
import { Sender } from '../../server/hub/sender.ts'
import { fixedJudge } from '../../server/hub/config.ts'
import { Hub } from '../../server/hub/hub.ts'
import { startServer } from '../../server/hub/server.ts'

const message = (id: string, kind: OutboundMessage['kind'], text: string, source = 'alma'): OutboundMessage =>
  ({ id, kind, text, channel: { source, thread: 't', address: { conversation: 'main' } } })

/** 假的 Alma：记下让它说过什么；`reply` 决定它实际说成什么、出不出错、跑没跑完。 */
function fakeAlma(reply: (text: string, attempt: number) => { said?: string; failed?: string; pending?: true } = text => ({ said: text })) {
  const jobs = new Map<string, { key: string; text: string; attempt: number }>()
  const asked: string[] = [], forgotten: string[] = []
  let counter = 0
  const channel: AlmaChannel = {
    async say(key, text) {
      const existing = [...jobs].find(([, job]) => job.key === key)
      if (existing) return existing[0]
      asked.push(text)
      const id = `job-${++counter}`
      jobs.set(id, { key, text, attempt: asked.filter(item => item === text).length })
      return id
    },
    async outcome(id) {
      const job = jobs.get(id)!
      const result = reply(job.text, job.attempt)
      return result.pending ? { done: false } : { done: true, said: result.said ?? null, ...(result.failed ? { failed: result.failed } : {}) }
    },
    async forget(id) { forgotten.push(id); jobs.delete(id) },
  }
  return { channel, asked, forgotten, jobs }
}
function setup(reply?: Parameters<typeof fakeAlma>[0]) {
  const outbox = new MemoryOutbox()
  const alma = fakeAlma(reply)
  const log: string[] = []
  let now = 0
  const sender = new Sender(outbox, alma.channel, { log: line => { log.push(line) }, pollMs: 1, timeoutMs: 50, retryMs: 1000, now: () => now })
  return { outbox, alma, log, sender, tick: (ms: number) => { now += ms } }
}

describe('发送方', () => {
  it('只主动发待决定和结果，按排队顺序一条一条发，发完记成已发并删掉 Alma 里用完的任务', async () => {
    const { outbox, alma, sender, log } = setup()
    outbox.send(message('ack-1', 'acknowledgement', '已接单：升依赖'))
    outbox.send(message('q-1', 'reply', '需要你决定（升依赖）：跨大版本升吗\n选项：升 / 只升小版本\n编号：abcd1234'))
    outbox.send(message('n-1', 'notice', '拿不准要不要接，这次没接：那个问题再看看'))
    outbox.send(message('gh-1', 'reply', '回到 PR 的一条评论', 'github'))
    outbox.send(message('r-1', 'reply', '已完成：升依赖\n小版本全部升完'))
    await sender.pump()
    expect(alma.asked).toEqual(['需要你决定（升依赖）：跨大版本升吗\n选项：升 / 只升小版本\n编号：abcd1234', '已完成：升依赖\n小版本全部升完'])
    expect(outbox.pending().map(item => item.id)).toEqual(['ack-1', 'n-1', 'gh-1'])
    expect([outbox.status('q-1'), outbox.status('r-1')]).toEqual(['sent', 'sent'])
    expect(alma.forgotten).toEqual(['job-1', 'job-2'])
    expect(log).toEqual([])
  })
  it('Alma 把通知改写了：照样算发出，但记一笔让你知道', async () => {
    const { outbox, sender, log } = setup(() => ({ said: '有个事要你定一下' }))
    outbox.send(message('q-1', 'reply', '需要你决定：升吗\n选项：升 / 不升'))
    await sender.pump()
    expect(outbox.status('q-1')).toBe('sent')
    expect(log).toEqual(['Alma 改写了通知 q-1。原文：需要你决定：升吗 选项：升 / 不升｜它说的：有个事要你定一下'])
  })
  it('只是换行和空格不一样，不算改写', async () => {
    const { outbox, sender, log } = setup(text => ({ said: ` ${text.replace('\n', '\n\n')} ` }))
    outbox.send(message('q-1', 'reply', '需要你决定：升吗\n选项：升 / 不升'))
    await sender.pump()
    expect(log).toEqual([])
  })
  it('Alma 那一轮出错：不算发出，删掉那个任务，过了重试间隔重建一个再发', async () => {
    const { outbox, alma, sender, log, tick } = setup((text, attempt) => attempt === 1 ? { failed: 'model timeout' } : { said: text })
    outbox.send(message('q-1', 'reply', '需要你决定：升吗'))
    await sender.pump()
    expect(outbox.status('q-1')).toBe('pending')
    expect(alma.forgotten).toEqual(['job-1'])
    expect(log).toEqual(['通知没发出去，稍后重试：Alma 没能说出这条通知：model timeout'])
    await sender.pump()
    expect(alma.asked).toHaveLength(1)
    tick(1000)
    await sender.pump()
    expect(alma.asked).toHaveLength(2)
    expect(outbox.status('q-1')).toBe('sent')
  })
  it('等了很久 Alma 还没说：不算发出，任务留着；下次接着等同一个，不会让它说两遍', async () => {
    let ready = false
    const { outbox, alma, sender, tick } = setup(text => ready ? { said: text } : { pending: true })
    const fresh = new Sender(outbox, alma.channel, { log: () => {}, pollMs: 1, timeoutMs: 0, retryMs: 0 })
    outbox.send(message('q-1', 'reply', '需要你决定：升吗'))
    await fresh.pump()
    expect(outbox.status('q-1')).toBe('pending')
    expect(alma.forgotten).toEqual([])
    ready = true
    await new Sender(outbox, alma.channel, { log: () => {}, pollMs: 1 }).pump()
    expect(alma.asked).toHaveLength(1)
    expect(outbox.status('q-1')).toBe('sent')
    void sender; void tick
  })
  it('上一轮还没发完时再叫它，不会重复发', async () => {
    let ready = false
    const { outbox, alma, sender } = setup(text => ready ? { said: text } : { pending: true })
    const long = new Sender(outbox, alma.channel, { log: () => {}, pollMs: 1, timeoutMs: 5000 })
    outbox.send(message('q-1', 'reply', '需要你决定：升吗'))
    const first = long.pump()
    await long.pump(); await long.pump()
    ready = true
    await first
    expect(alma.asked).toHaveLength(1)
    void sender
  })
})

describe('交出去就算发了的通道（apprise）', () => {
  it('没有 outcome：say 成功就记成已发，不等；say 出错不算发出，过了重试间隔再发', async () => {
    const outbox = new MemoryOutbox()
    const said: string[] = []
    let up = false, now = 0
    const sender = new Sender(outbox, { async say(key, text) { if (!up) throw new Error('HTTP 502'); said.push(text); return key } }, { log: () => {}, retryMs: 1000, now: () => now })
    outbox.send(message('r-1', 'reply', '已完成：升依赖'))
    await sender.pump()
    expect([said, outbox.status('r-1')]).toEqual([[], 'pending'])
    up = true
    await sender.pump()
    expect(said).toEqual([])
    now += 1000
    await sender.pump()
    expect([said, outbox.status('r-1')]).toEqual([['已完成：升依赖'], 'sent'])
  })
  it('给 Alma 写的通知整理成卡片：第一行去掉加粗当标题，其余当正文；给 Alma 的注释和反引号不要', () => {
    const text = [`${tag('acme', 12)}**需要你决定**（升依赖）`, '跨大版本升吗', '- 升\n- 不升', '编号 `abcd1234`',
      '<!-- 给 Alma：这是 bruma 中台的待决定。运行 bruma answer abcd1234 "<选项原文>" -->'].join('\n\n')
    expect(appriseNotice(text)).toEqual({ title: '【acme #12】需要你决定（升依赖）', body: '跨大版本升吗\n\n- 升\n- 不升\n\n编号 abcd1234' })
    expect(appriseNotice('**已完成**（整理资料）')).toEqual({ title: '已完成（整理资料）', body: '已完成（整理资料）' })
  })
  it('带中台的令牌 POST 给收件服务；对方没回 200 就报错，不装作发了', async () => {
    const calls: { url: string; auth: string | null; body: unknown }[] = []
    let status = 200
    const send = (async (url: string, init: RequestInit) => {
      calls.push({ url, auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) })
      return new Response('{}', { status })
    }) as unknown as typeof fetch
    const channel = appriseChannel({ url: 'https://inbox.example/inbox/notify', token: 'hub-token', send })
    expect(await channel.say('k1', '**已上线**（x）\n\n线上版本 abc')).toBe('k1')
    expect(calls).toEqual([{ url: 'https://inbox.example/inbox/notify', auth: 'Bearer hub-token', body: { title: '已上线（x）', body: '线上版本 abc' } }])
    status = 502
    await expect(channel.say('k2', 'x')).rejects.toThrow('HTTP 502')
  })
})

describe('通往 Alma 的通道', () => {
  function access(state: { jobs?: unknown[]; runs?: unknown[]; personal?: unknown }) {
    const ran: string[][] = []
    const fetched: string[] = []
    const send = (async (url: string) => {
      fetched.push(url)
      const body = url.endsWith('/api/cron/jobs') ? state.jobs ?? [] : url.includes('/runs') ? state.runs ?? [] : state.personal ?? { settings: { threadId: 'main-thread' } }
      return new Response(JSON.stringify(body))
    }) as typeof fetch
    const run = async (args: string[]) => { ran.push(args); return args[1] === 'add' ? '✅ Job created: 8df1d51a-a2fb-4c20-8194-980d863e6abf "x" [at:...]\n' : '' }
    return { channel: almaChannel({ api: 'http://alma.test/', run, send, now: () => Date.parse('2026-11-14T20:00:00Z') }), ran, fetched }
  }
  it('让 Alma 说一段话：在主对话里建一个 10 秒后触发的一次性任务，提示里要求原样转述', async () => {
    const { channel, ran } = access({})
    expect(await channel.say('abc123', '需要你决定：升吗')).toBe('8df1d51a-a2fb-4c20-8194-980d863e6abf')
    expect(ran).toEqual([['cron', 'add', 'bruma 中台 · 通知 · abc123', 'at', '2026-11-14T20:00:10.000Z', '--mode', 'main', '--thread-id', 'main-thread', '--timeout', '2m',
      '--prompt', `${RELAY_PROMPT}需要你决定：升吗`]])
  })
  it('任务名显示在 Alma 每条通知顶上：取通知开头的加粗标题，人看得懂；已经按新名字建过的不再建', async () => {
    const { channel, ran } = access({ jobs: [{ id: 'new-job', name: 'bruma 中台 · 需要你决定 · def45678' }] })
    expect(await channel.say('abc123', '**按默认继续了**（给 acme 加日志清理）\n\n选了：30 天')).toBe('8df1d51a-a2fb-4c20-8194-980d863e6abf')
    expect(ran[0]![2]).toBe('bruma 中台 · 按默认继续了 · abc123')
    expect(await channel.say('def456789abc', '**需要你决定**（x）')).toBe('new-job')
    expect(ran).toHaveLength(1)
  })
  it('通知第一行开头带项目标记的：任务名照样取出状态，项目接在后面；已经按这个名字建过的不再建', async () => {
    const { channel, ran } = access({ jobs: [{ id: 'made', name: 'bruma 中台 · 已上线 · fork-api #4 · 99887766' }] })
    await channel.say('abc12345', `${tag('acme', 7)}**需要你决定**（x）\n\n- 默认开`)
    await channel.say('bcd23456', `${tag('acme')}**已完成**（y）`)
    await channel.say('cde34567', `${tag('fork-api', 4)}**PR 检查没过，已转成草稿**（z）\n\n检查没通过`)
    expect(ran.map(args => args[2])).toEqual(['bruma 中台 · 需要你决定 · acme #7 · abc12345', 'bruma 中台 · 已完成 · acme · bcd23456',
      'bruma 中台 · PR 检查没过，已转成草稿 · fork-api #4 · cde34567'])
    expect(await channel.say('9988776655', `${tag('fork-api', 4)}**已上线**（w）`)).toBe('made')
    expect(ran).toHaveLength(3)
  })
  it('同一条通知的任务已经在了：直接用它，不再建', async () => {
    const { channel, ran } = access({ jobs: [{ id: 'old-job', name: 'bruma-abc123' }, { id: 'other', name: 'Check in' }] })
    expect(await channel.say('abc123', '需要你决定：升吗')).toBe('old-job')
    expect(ran).toEqual([])
  })
  it('读运行结果：没跑完、跑完了、出错了；“送达成功”的标记不算出错', async () => {
    expect(await access({ runs: [] }).channel.outcome('j')).toEqual({ done: false })
    expect(await access({ runs: [{ startedAt: 'x' }] }).channel.outcome('j')).toEqual({ done: false })
    expect(await access({ runs: [{ completedAt: 'x', result: '需要你决定：升吗', error: '[Delivery Success]' }] }).channel.outcome('j')).toEqual({ done: true, said: '需要你决定：升吗' })
    expect(await access({ runs: [{ completedAt: 'x', error: 'Timed out after 120s' }] }).channel.outcome('j')).toEqual({ done: true, said: null, failed: 'Timed out after 120s' })
  })
  it('Alma 里没有主对话、命令输出看不懂，都报错而不是装作发了', async () => {
    await expect(access({ personal: { settings: {} } }).channel.say('k', 't')).rejects.toThrow('还没有主对话')
    const send = (async (url: string) => new Response(url.endsWith('/api/cron/jobs') ? '[]' : '{"settings":{"threadId":"main-thread"}}')) as typeof fetch
    await expect(almaChannel({ api: 'http://alma.test', run: async () => 'something else', send }).say('k', 't')).rejects.toThrow('没看懂 alma cron add 的输出')
  })
  it('删掉用完的任务', async () => {
    const { channel, ran } = access({})
    await channel.forget('8df1d51a')
    expect(ran).toEqual([['cron', 'remove', '8df1d51a']])
  })
})

describe('接进常驻进程', () => {
  it('执行方提了问题：中台推进之后，发送方把它交给 Alma 说出来，发件箱清空', async () => {
    const alma = fakeAlma()
    const hub = new Hub({ owner: { source: 'alma', id: 'me' }, projects: [], judge: fixedJudge({ project: null, mode: 'headless' }) })
    const sender = new Sender(hub.outbox, alma.channel, { log: () => {}, pollMs: 1 })
    const running = await startServer(hub, { port: 0, tickMs: 60_000, sender })
    try {
      const call = async (path: string, body: unknown) => (await fetch(`http://127.0.0.1:${running.port}${path}`, { method: 'POST', body: JSON.stringify(body) })).json() as Promise<any>
      const { ticket } = await call('/requests', { id: 'm1', text: '整理一份资料' })
      await call('/jobs/claim', { worker: 'w' })
      await call(`/tickets/${ticket.id}/started`, {})
      const blocked = await call(`/tickets/${ticket.id}/report`, { state: 'blocked', summary: '范围没定', question: '要英文资料吗', options: ['要', '不要'] })
      const id = blocked.ticket.attention.id
      await expect.poll(() => alma.asked).toEqual([[`**需要你决定**（整理一份资料）`, '要英文资料吗', '- 要\n- 不要', `编号 \`${id}\``,
        `<!-- 给 Alma：这是 bruma 中台的待决定，不是你的例行任务。他回复其中一个选项时，运行 bruma answer ${id} "<选项原文>"，把命令的结果告诉他；不要转给别的任务。 -->`].join('\n\n')])
      await expect.poll(() => hub.outbox.pending()).toEqual([])
    } finally { await running.close() }
  })
})
