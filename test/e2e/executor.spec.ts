/** Mac 上的执行方：真的中台（内存存储、固定判断）+ 假的 herdr、假的 Alma 接口和假的 git，看它怎么领活、开会话、转消息、盯停滞。 */
import { lstatSync, mkdirSync, mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fixedJudge, parseHubConfig, type FixedAnswer } from '../../server/hub/config.ts'
import { Hub } from '../../server/hub/hub.ts'
import { startServer, type Running } from '../../server/hub/server.ts'
import { Executor, OUTPUT_CHARS, brief, runShell, sharedInFlight, type ExecutorOptions, type InFlight } from '../../mac/executor/mac.ts'
import { RETURN_LABEL, SESSION_LABEL, TICKET_LABEL, type Herdr } from '../../mac/executor/herdr.ts'
import { loadReturn, notePush, saveReturn, saveShipment } from '../../mac/hooks/handoff.mjs'
import { ResumeError, pick, resume, resumeArgs } from '../../mac/executor/resume.ts'
import { almaSleep, waking } from '../../mac/executor/sleep.ts'
import type { Shell } from '../../mac/executor/delivery.ts'
import { fakeCodex, fakeGitHub, noisyBoxciRun } from '../mac/fake-github.ts'

let running: Running | undefined
const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  await running?.close(); running = undefined
})
/** 一个测试里要先后起几个中台时，起下一个之前关掉上一个。 */
async function shut() { await running?.close(); running = undefined }

/**
 * 假的 herdr：新开的会话默认先停在 Claude Code 的信任确认上（光标在“No”），按键选了“Yes”才就绪；codex 是新版 Codex 的那一屏（光标已在“Trust and continue”，
 * 过这一问之前和真的 hc 一样认不出 agent、报成只剩 shell），
 * late 晚一拍才出信任确认（herdr 先报空闲），ready 直接就绪，stuck 一直不就绪。
 * `tasks` 记下发进会话的每条任务，附上那个会话的目录和 agent。会话状态由测试来改。
 * 假的 Alma 只管两件事：列出它看得到的会话；会话休眠（`nap` 让一个会话睡着：agent 没了、只剩 shell，叫醒在原窗口接上，`woken` 记下叫醒过哪些）。
 * `hidden` 时它列不出会话，`down` 时它没开，`unwakeable` 里的会话叫不醒（起 agent 失败）。
 */
const CLAUDE_TRUST = ['Quick safety check: Is this a project you created or one you trust?', 'No, exit', 'Yes, I trust this folder']
const CODEX_TRUST = ['Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.', '1. Trust and continue', '2. Back to Agent Command Center']
/** 画出信任确认这一屏，光标停在第 `cursor` 个选项上。 */
const trustScreen = (lines: string[], cursor: number, mark = '❯') =>
  [` ${lines[0]}`, '', ...lines.slice(1).map((line, index) => `${index === cursor ? ` ${mark} ` : '   '}${line}`), '', ' Enter to confirm · Esc to cancel'].join('\n')
type Opening = 'trust' | 'codex' | 'late' | 'ready' | 'stuck'
function fakeAlma(opening: Opening = 'trust') {
  const chats = new Map<string, { pane_id: string; agent: string | null; starting?: string; status: string; cwd: string; folder: string; ticket: string; labels?: Record<string, string>; screen: string; late?: boolean; prompt?: string[] | undefined; cursor?: number; mark?: string }>()
  const tasks: any[] = []
  const keys: any[] = []
  const closed: string[] = []
  const opened: any[] = []
  const state = { hidden: false, down: false, unwakeable: new Set<string>() }
  const asleep = new Map<string, { agent: string; session: string }>()
  const woken: string[] = []
  const nap = (pane: string, session: string) => {
    const chat = chats.get(pane)!
    asleep.set(pane, { agent: chat.agent!, session })
    Object.assign(chat, { agent: null, status: '' })
  }
  let next = 1
  const herdr: Herdr = {
    panes: async () => new Map([...chats.values()].map(chat => [chat.pane_id, { id: chat.pane_id, agent: chat.agent, status: chat.status, cwd: chat.cwd }])),
    async open({ cwd, agent, folder, labels = {}, args = [] }) {
      const ticket = labels[TICKET_LABEL] ?? ''
      opened.push({ cwd, agent, folder, labels, args })
      const pane = `w1:p${next++}`
      const prompt = opening === 'trust' ? CLAUDE_TRUST : opening === 'codex' ? CODEX_TRUST : undefined
      const mark = opening === 'codex' ? '›' : '❯'
      chats.set(pane, { pane_id: pane, agent: opening === 'codex' ? null : agent, starting: agent, status: opening === 'stuck' ? 'working' : 'idle', cwd, folder, ticket, labels,
        screen: prompt ? trustScreen(prompt, 0, mark) : '', late: opening === 'late', ...(prompt ? { prompt, cursor: 0, mark } : {}) })
      return pane
    },
    async read(pane) {
      const chat = chats.get(pane)!
      const text = chat.screen
      // late：第一次读屏幕时信任确认还没画出来，herdr 却已经报空闲；读完这一次它才出现。
      if (chat.late) Object.assign(chat, { late: false, prompt: CLAUDE_TRUST, cursor: 0, screen: trustScreen(CLAUDE_TRUST, 0) })
      return text
    },
    async keys(pane, pressed) {
      const chat = chats.get(pane)!
      keys.push({ pane, keys: pressed })
      for (const key of pressed) {
        if (!chat.prompt) continue
        if (key === 'down') chat.cursor = Math.min(chat.cursor! + 1, chat.prompt.length - 2)
        if (key === 'up') chat.cursor = Math.max(chat.cursor! - 1, 0)
        if (key === 'enter') {
          const chosen = chat.prompt[chat.cursor! + 1]!
          Object.assign(chat, { prompt: undefined, screen: '', status: 'idle', agent: /yes|trust and continue/i.test(chosen) ? chat.starting! : null })
        }
      }
      if (chat.prompt) chat.screen = trustScreen(chat.prompt, chat.cursor!, chat.mark)
    },
    async send(pane, text) {
      const chat = chats.get(pane)!
      // 和真的一样：信任确认还开着时发进去的字不算数，末尾的回车把光标所在的那一项选上（默认是“不信任，退出”）。
      if (chat.prompt) { await herdr.keys(pane, ['enter']); return }
      tasks.push({ pane, text, cwd: chat.cwd, agent: chat.agent, folder: chat.folder, ticket: chat.ticket })
      chat.status = 'working'
    },
    labelled: async (key, value) => [...chats.values()].filter(chat => (key === TICKET_LABEL ? chat.ticket : chat.labels?.[key]) === value).map(chat => chat.pane_id),
    async close(pane) { chats.delete(pane); closed.push(pane) },
    parent: async () => undefined,
  }
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url)
    if (!href.startsWith('http://alma')) return fetch(url, init)
    if (state.down) throw new TypeError('fetch failed')
    const path = new URL(href).pathname
    if (path === '/api/herdr/workspaces') return Response.json({ workspaces: [{ chats: state.hidden ? [] : [...chats.values()].map(chat => ({ pane_id: chat.pane_id })) }] })
    if (path === '/api/herdr/sleeping') return Response.json({ panes: [...asleep].map(([pane_id, { agent, session }]) => ({ pane_id, agent, agent_session: { agent, kind: 'id', value: session }, asleep: true })) })
    if (path === '/api/herdr/wake') {
      const { pane } = JSON.parse(String(init?.body)) as { pane: string }
      const sleeping = asleep.get(pane)
      if (sleeping && state.unwakeable.has(pane)) return Response.json({ error: { code: 'start_failed', message: 'claude --resume 起不来' } }, { status: 500 })
      if (sleeping) { asleep.delete(pane); woken.push(pane); Object.assign(chats.get(pane)!, { agent: sleeping.agent, status: 'idle' }) }
      return Response.json({ ok: true })
    }
    return Response.json({ error: { message: `假 Alma 没有 ${path}` } }, { status: 404 })
  }) as typeof fetch
  return { chats, tasks, keys, closed, opened, state, send, herdr, nap, woken }
}

async function setup(judge = '{ project: acme, mode: herdr }', extra = '', projectAgent = '', opening: Opening = 'trust', override: Partial<ExecutorOptions> & { path?: string } = {}) {
  const config = parseHubConfig(`
owner: me
projects:
  - { name: acme, description: API 网关, host: mac, path: ${override.path ?? '/repos/acme'}, repo: owner/app, delivery: true${projectAgent ? `, agent: ${projectAgent}` : ''} }
judge: ${judge}
${extra}
`)
  const hub = new Hub({ owner: config.owner, projects: config.projects, judge: fixedJudge(config.judge as FixedAnswer) })
  running = await startServer(hub, { port: 0, tickMs: 60_000, agents: config.agents, onError: error => { throw error } })
  const base = `http://127.0.0.1:${running.port}`
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return await response.json() as any
  }
  const alma = fakeAlma(opening)
  const git: string[][] = []
  /** `git worktree list --porcelain` 的输出：哪些目录检出着哪条分支。 */
  const checkouts = { list: '' }
  /** `git for-each-ref` 列出的本机分支，一行一个。 */
  const refs = { list: '' }
  /** 切版本时 origin 上的 tag（`git ls-remote` 的输出）和这次合进来的提交（`git log -z --format=%B`）；默认都没有，不出版本。 */
  const versions = { tags: '', log: '' }
  const workRoot = mkdtempSync(join(tmpdir(), 'bruma-executor-'))
  const logs: string[] = []
  // codex、gh、shell 一律是假的：测试里绝不起真的 codex，也不碰真的 GitHub。
  const codex = fakeCodex()
  const github = fakeGitHub()
  const shells: string[] = []
  let deployed = 'base0'
  /** 模拟出事：发布前拉 main 时网络断几次、发布命令失败几次；`hold` 让检查卡在半路，等它了结才往下走。 */
  const outage: { fetch: number; publish: number; check?: Shell; hold?: Promise<void>; /** 发布命令说还有一步要人做（退出码 3）时最后一行说什么。 */ manual?: string } = { fetch: 0, publish: 0 }
  const shell = async (command: string, options: { env?: Record<string, string> }): Promise<Shell> => {
    shells.push(command)
    if (command.startsWith('boxci') && outage.hold) await outage.hold
    if (command.startsWith('boxci') && outage.check) return outage.check
    if (command === './scripts/deploy.sh' && outage.publish > 0) { outage.publish -= 1; return { code: 1, output: '超过 45 分钟，已结束' } }
    if (options.env?.BRUMA_COMMIT) deployed = options.env.BRUMA_COMMIT
    if (command === './scripts/deploy.sh' && outage.manual) return { code: 3, output: `已上线 web\n${outage.manual}` }
    return { code: 0, output: command.startsWith('ssh') ? `{"version":"${deployed}"}` : '' }
  }
  // 打回交接写在临时目录：测试绝不碰本机真的 ~/.local/share/bruma。
  const handoff = mkdtempSync(join(tmpdir(), 'bruma-handoff-'))
  /** `claude agents --json` 列出的正在跑的 Claude Code 会话、`claude auth status` 登录了没有；测试绝不调真的 claude。 */
  const live = { sessions: [] as { sessionId: string; status: string }[], loggedIn: true }
  const options: ExecutorOptions = { hub: base, alma: 'http://alma', worker: 'mac-1', host: 'mac', workRoot, send: alma.send, herdr: alma.herdr, lingerMs: 0, log: line => { logs.push(line) }, handoffDir: handoff,
    checkMs: 60_000, retryMs: 20, readyMs: 5_000, pause: async () => {}, codex: codex.codex, shell,
    // 查过哪个版本的 Alma 记在临时目录：测试绝不读写本机真的记录。
    almaVersion: async () => '0.4.1399', almaState: join(handoff, 'alma.json'),
    // 统筹的登记放临时目录：测试绝不读本机真的 Alma 统筹。
    leads: join(handoff, 'leads.json'),
    run: async (command, args) => {
      if (command === 'gh') return await github.gh(args)
      // 没登录时真的 claude 也是在标准输出给出 loggedIn: false、退出码 1，`run` 就抛错。
      if (command === 'claude' && args[0] === 'auth') { if (!live.loggedIn) throw new Error('claude auth status 失败：Command failed'); return JSON.stringify({ loggedIn: true }) }
      if (command === 'claude') return JSON.stringify(live.sessions)
      git.push([command, ...args])
      if (args.includes('fetch') && args.includes('refs/heads/main') && outage.fetch > 0) { outage.fetch -= 1; throw new Error('git fetch 失败：Error in the HTTP2 framing layer') }
      if (args.includes('origin/HEAD')) return 'origin/main\n'
      // 切版本：origin 上的 tag、这次合进来的提交按 `versions` 回；提交出来的是 release1，推上去它就在 main 上。
      if (args.includes('ls-remote')) return versions.tags
      if (args.includes('-z') && args.includes('--format=%B')) return versions.log
      if (args.includes('rev-parse') && args.at(-1) === 'HEAD') return 'release1\n'
      if (args.includes('--atomic')) github.state.main.push('release1')
      if (args.includes('--verify')) throw new Error('没有这个分支')
      if (args.includes('worktree') && args.includes('list')) return checkouts.list
      if (args.includes('for-each-ref')) return refs.list
      // 和真的一样把 worktree 的目录建出来：只留本机的文档要链进去。
      if (args[2] === 'worktree' && args[3] === 'add') mkdirSync(args[4] === '-b' ? args[6]! : args[4]!, { recursive: true })
      return ''
    }, ...override }
  const executor = new Executor(options)
  const ask = async (text: string) => (await call('POST', '/requests', { text })).ticket
  // 结束一轮无头的活之后，等执行方真的处理完（回报发出去了）再往下断言：机器忙的时候固定等几十毫秒不够。
  const finish = codex.finish
  codex.finish = async result => { await finish(result); await executor.idle() }
  return { call, alma, git, workRoot, executor, options, ask, base, logs, codex, github, shells, outage, handoff, checkouts, refs, live, versions, hub }
}

describe('Mac 执行方', () => {
  it('领到有项目的活：开 worktree、按项目默认用 claude 开 herdr 会话，交代回报方法，记下会话和 agent', async () => {
    const { call, alma, git, workRoot, executor, ask, base } = await setup()
    const ticket = await ask('给 acme 加个按分组限速的开关')
    await executor.take()

    const short = ticket.id.slice(0, 8)
    // 先拉远端再开分支，免得从上一张单合并之前的 main 开出来。
    const fetched = git.findIndex(call => call.join(' ') === 'git -C /repos/acme fetch origin')
    const added = git.findIndex(call => call.join(' ') === `git -C /repos/acme worktree add -b bruma/${short} ${join(workRoot, short)} origin/main`)
    expect(fetched).toBeGreaterThanOrEqual(0)
    expect(added).toBeGreaterThan(fetched)
    expect(alma.tasks).toHaveLength(1)
    // 会话开在 worktree 里，但归到项目目录的工作区；带着工单的标签。
    expect(alma.tasks[0]).toMatchObject({ cwd: join(workRoot, short), agent: 'claude', folder: '/repos/acme', ticket: short })
    expect(alma.tasks[0].text).toContain(`BRUMA_URL=${base} bruma report ${short} ready`)
    expect(alma.tasks[0].text).toContain(`分支 bruma/${short}`)
    const { ticket: started } = await call('GET', `/tickets/${ticket.id}`)
    expect(started.execution).toMatchObject({ host: 'mac', session: 'w1:p1', agent: 'claude', branch: `bruma/${short}`, directory: join(workRoot, short) })
    expect(started.assignments.at(-1).state).toBe('running')
  })

  it('工单、打回修的 worktree 开在仓库外：只留本机的 CLAUDE.md、ROADMAP 从项目目录链进去', async () => {
    const main = mkdtempSync(join(tmpdir(), 'bruma-main-'))
    writeFileSync(join(main, 'CLAUDE.md'), '# acme\n'); writeFileSync(join(main, 'ROADMAP.md'), '# roadmap\n')
    const { executor, ask, workRoot, codex } = await setup(undefined, '', '', 'trust', { path: main })
    const ticket = await ask('给 acme 加个按分组限速的开关')
    await executor.take()
    const short = ticket.id.slice(0, 8)
    expect(readFileSync(join(workRoot, short, 'CLAUDE.md'), 'utf8')).toBe('# acme\n')
    expect(lstatSync(join(workRoot, short, 'ROADMAP.md')).isSymbolicLink()).toBe(true)
    // 你自己开的 PR 被打回、分支没在本机检出：给它开的 worktree 也链上。
    codex.reviews.push('{"findings":[{"title":"app.js:3 少了错误处理","text":"上游挂了就 500"}]}')
    await executor.scan()
    expect(readFileSync(join(workRoot, 'pr-app-7', 'CLAUDE.md'), 'utf8')).toBe('# acme\n')
  })

  it('项目登记的 agent 覆盖全局默认；需求里点名“用 claude”又覆盖项目的', async () => {
    const { alma, executor, ask } = await setup('{ project: acme, mode: herdr }', 'agents: { herdr: claude }', 'codex')
    await ask('给 acme 修个 bug')
    await executor.take()
    await ask('用 Claude Code 给 acme 加个开关')
    await executor.take()
    expect(alma.tasks.map(task => task.agent)).toEqual(['codex', 'claude'])
  })

  it('无头的活起 codex exec，不开 herdr：模型跟本机 Codex 的默认，交代里写明中途没人回答；没项目的活只建空目录，不碰 git', async () => {
    const { alma, git, workRoot, executor, ask, call, codex } = await setup('{ project: null, mode: headless }')
    const ticket = await ask('查一下今天的汇率')
    const claimed = await call('POST', '/jobs/claim', { worker: 'mac-1', host: 'mac' })
    expect(claimed.job).toMatchObject({ agent: 'codex' })
    expect(claimed.job).not.toHaveProperty('model')
    await executor.take()
    const short = ticket.id.slice(0, 8)
    expect(git).toEqual([])
    expect(existsSync(join(workRoot, short))).toBe(true)
    expect(alma.tasks).toEqual([])
    expect(codex.jobs[0]).toMatchObject({ directory: join(workRoot, short) })
    expect(codex.jobs[0]!.prompt).toContain('专用的空目录')
    expect(codex.jobs[0]!.prompt).toContain('中途没人回答你')
    const { ticket: started } = await call('GET', `/tickets/${ticket.id}`)
    expect(started.execution).toMatchObject({ host: 'mac', session: 'codex:thread-1', agent: 'codex' })
    expect(started.assignments.at(-1).state).toBe('running')
  })

  it('无头这一轮结束没回报：退出码 0 替它报做完（附最后回复），非 0 报做不了；它自己报过的不改', async () => {
    const { executor, ask, call, codex } = await setup('{ project: null, mode: headless }')
    const done = await ask('查一下今天的汇率')
    await executor.take()
    await codex.finish({ code: 0, last: '今天 1 美元合 7.1 元' })
    expect((await call('GET', `/tickets/${done.id}`)).ticket).toMatchObject({ ended: { outcome: 'completed' } })
    expect((await call('GET', `/tickets/${done.id}`)).ticket.assignments.at(-1).report.summary).toBe('今天 1 美元合 7.1 元')

    const crashed = await ask('查一下明天的天气')
    await executor.take()
    await codex.finish({ code: 1, tail: 'stream disconnected' })
    expect((await call('GET', `/tickets/${crashed.id}`)).ticket.assignments.at(-1).report).toMatchObject({ state: 'failed', summary: expect.stringContaining('stream disconnected') })

    const asked = await ask('查一下下周的会议')
    await executor.take()
    await call('POST', `/tickets/${asked.id}/report`, { state: 'blocked', summary: '日历没权限', question: '给不给日历权限', options: ['给', '不给'] })
    await codex.finish({ code: 0, last: '我先停下等你' })
    expect((await call('GET', `/tickets/${asked.id}`)).ticket.assignments.at(-1).report).toMatchObject({ state: 'blocked' })
  })

  it('无头会话等你回答：回答到了接着原会话跑一轮（codex exec resume）；还在跑就等这一轮完再交给它', async () => {
    const { executor, ask, call, codex } = await setup('{ project: null, mode: headless }')
    const ticket = await ask('查一下下周的会议')
    await executor.take()
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'blocked', summary: '日历没权限', question: '给不给日历权限', options: ['给', '不给'] })
    const { ticket: asked } = await call('GET', `/tickets/${ticket.id}`)
    await call('POST', '/answers', { attention: asked.attention.id, option: '给' })
    await executor.deliver(ticket.id)               // 第一轮还没结束：先存着
    expect(codex.jobs).toHaveLength(1)
    await codex.finish({ code: 0 })
    expect(codex.jobs[1]).toMatchObject({ resume: 'thread-1' })
    expect(codex.jobs[1]!.prompt).toContain('给')
    // 它报过 blocked，这一轮结束不会被当成“没回报”。
    expect((await call('GET', `/tickets/${ticket.id}`)).ticket.ended).toBeUndefined()
  })

  it('叫停无头的单就结束它的进程；进程不在了又没回报（比如 Alma 重启），连着两次看到才报给你', async () => {
    const first = await setup('{ project: null, mode: headless }')
    const stopped = await first.ask('查一下汇率')
    await first.executor.take()
    await first.call('POST', `/tickets/${stopped.id}/stop`, { reason: '不要了' })
    await first.executor.halt(stopped.id, '不要了')
    expect(first.codex.live[0]!.stopped).toBe(true)

    const lost = await first.ask('查一下天气')
    await first.executor.take()
    // 换一个执行方，相当于执行方进程重起（Bruma.app 重起它），手上没有那个进程。
    const restarted = new Executor({ hub: first.base, alma: 'http://alma', worker: 'mac-1', host: 'mac', workRoot: first.workRoot, send: first.alma.send,
      log: () => {}, codex: first.codex.codex, run: async () => '', handoffDir: first.handoff })
    await restarted.check()
    expect((await first.call('GET', `/tickets/${lost.id}`)).ticket.attention).toBeUndefined()
    await restarted.check()
    expect((await first.call('GET', `/tickets/${lost.id}`)).ticket.attention.question).toContain('codex:thread-2')
  })

  it('换代码时旧执行方的无头会话还在跑：新执行方不当它不在了；新消息等这一轮跑完再交给它，不另起一个', async () => {
    const inFlight: InFlight = { runs: new Map(), held: new Map(), delivering: new Set(), lanes: new Map() }
    const { executor, options, ask, call, codex } = await setup('{ project: null, mode: headless }', '', '', 'trust', { inFlight })
    const ticket = await ask('查一下下周的会议')
    await executor.take()
    const reloaded = new Executor(options)
    await reloaded.check()
    await reloaded.check()
    expect((await call('GET', `/tickets/${ticket.id}`)).ticket.attention).toBeUndefined()

    await call('POST', `/tickets/${ticket.id}/report`, { state: 'blocked', summary: '日历没权限', question: '给不给日历权限', options: ['给', '不给'] })
    const { ticket: asked } = await call('GET', `/tickets/${ticket.id}`)
    await call('POST', '/answers', { attention: asked.attention.id, option: '给' })
    await reloaded.deliver(ticket.id)
    expect(codex.jobs, '旧的这一轮还在跑：先存着').toHaveLength(1)
    await codex.finish({ code: 0 })
    expect(codex.jobs[1]).toMatchObject({ resume: 'thread-1' })
    expect(codex.jobs[1]!.prompt).toContain('给')
  })

  it('有仓库的项目：交代里只要求开 PR、报做完时附链接；报了就交付，审查没过把意见发回原会话', async () => {
    const { executor, ask, call, alma, codex, github } = await setup()
    const ticket = await ask('给 acme 加个 /ping')
    await executor.take()
    const short = ticket.id.slice(0, 8)
    expect(alma.tasks[0].text).toContain('ready "<结果>，<PR 链接>"')
    expect(alma.tasks[0].text).toContain('在 owner/app 开 PR（不要开草稿')
    expect(alma.tasks[0].text).not.toContain('--pr')

    codex.reviews.push('{"findings":[{"title":"app.js:3 少了错误处理","text":"上游挂了就 500"}]}')
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'ready', summary: '加好了，https://github.com/owner/app/pull/7' })
    await executor.ship(ticket.id)
    expect(codex.jobs.at(-1)).toMatchObject({ review: { effort: 'xhigh' } })
    expect(alma.tasks[1]).toMatchObject({ pane: 'w1:p1' })
    expect(alma.tasks[1].text).toContain('app.js:3 少了错误处理')
    expect(alma.tasks[1].text).toContain(`ready "<改了什么>，https://github.com/owner/app/pull/7"`)
    const returned = (await call('GET', `/tickets/${ticket.id}`)).ticket
    expect(returned.ended).toBeUndefined()
    expect(returned.assignments.at(-1).report).toMatchObject({ state: 'progress', summary: expect.stringContaining('审查没过') })
    expect(github.calls.some(call => call[1] === 'merge')).toBe(false)
  })

  it('定时查 GitHub：你自己开的非草稿 PR 自动交付，上线后经 Alma 告诉你；草稿、没交付配置的仓库不碰', async () => {
    const { executor, call, codex, github, shells } = await setup()
    github.state.pr.draft = true
    await executor.scan()
    expect(codex.jobs).toEqual([])

    github.state.pr.draft = false
    github.state.files.set('.bruma/project.yml', 'description: app\n')
    await executor.scan()
    expect(codex.jobs).toEqual([])
    expect(shells).toEqual([])
    expect(github.state.pr.merged).toBe(false)

    github.state.files.set('.bruma/project.yml', 'description: app\nstages:\n  test:\n    - npm test\ndelivery:\n  review: .bruma/review.md\n  check: test\n  publish: ./scripts/deploy.sh\n  health: ssh hub-host curl -fsS http://127.0.0.1:4600/health\n  wait: 10\n')
    await executor.scan()
    // 没有工单：按项目默认的 agent（claude）定审查深度，在项目自己的仓库里检出。
    expect(codex.jobs[0]).toMatchObject({ review: { effort: 'xhigh' } })
    expect(shells).toContain('./scripts/deploy.sh')
    expect(github.state.pr).toMatchObject({ merged: true })
    const { messages } = await call('GET', '/outbox')
    expect(messages.map((item: any) => item.text)).toEqual(['【acme #7】**已上线**（加个 /ping）\n\n已合并并上线，线上版本 merge-o：https://github.com/owner/app/pull/7'])
    // 带着 PR 和颜色：飞书挂进这个 PR 的话题、上线是绿的。
    expect(messages.map((item: any) => [item.pr, item.tone])).toEqual([['owner/app#7', 'success']])
  })

  it('交付只处理头分支在本仓库里的 PR：从别人的分叉开的不检查、不审查、不合并，留给你自己处理，日志里记一笔、同一个只记一次；本仓库分支开的照常交付', async () => {
    const { executor, call, codex, github, shells, logs } = await setup()
    github.state.pr.head.repo = { full_name: 'stranger/app' }
    await executor.scan()
    await executor.scan()
    expect(codex.jobs).toEqual([])
    expect(shells).toEqual([])
    expect(github.state.pr).toMatchObject({ merged: false, draft: false, labels: [] })
    expect(github.state.statuses.size).toBe(0)
    expect((await call('GET', '/outbox')).messages).toEqual([])
    // 挑 PR 时就跳过：不进交付的队伍，日志里也只有这一笔。
    expect(logs.filter(line => line.includes('owner/app#7'))).toEqual(['owner/app#7 是从别人的分叉开的 PR，交付不碰，留给你自己处理'])

    github.state.pr.head.repo = { full_name: 'owner/app' }
    await executor.scan()
    expect(github.state.pr).toMatchObject({ merged: true })
  })

  it('工单报做完时附的链接指向从别人的分叉开的 PR：一样不交付，日志里记一笔', async () => {
    const { executor, ask, call, codex, github, shells, logs } = await setup()
    const ticket = await ask('看看 acme 的 #7')
    await executor.take()
    Object.assign(github.state.pr.head, { repo: { full_name: 'stranger/app' }, ref: `bruma/${ticket.id.slice(0, 8)}` })
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'ready', summary: '看过了，https://github.com/owner/app/pull/7' })
    await executor.ship(ticket.id)
    expect(logs.filter(line => line.includes('分叉'))).toEqual(['owner/app#7 是从别人的分叉开的 PR，交付不碰，留给你自己处理'])
    await executor.scan()
    expect(codex.jobs).toEqual([])
    expect(shells).toEqual([])
    expect(github.state.pr).toMatchObject({ merged: false, draft: false })
    expect(github.state.statuses.size).toBe(0)
    expect(logs.filter(line => line.includes('分叉')), '同一个只记一次').toHaveLength(1)
  })

  it('发布命令说还有一步要人做：上线通知的标题和正文都说出来，不报发布失败；要你动手，飞书上红色、@你', async () => {
    const { executor, call, github, outage } = await setup()
    await call('POST', '/projects', { host: 'mac', projects: [{ name: 'acme', description: 'd', path: '/repos/acme', repo: 'owner/app', delivery: true }] })
    outage.manual = '这次合并改了数据库的写法：先备份数据库，再到线上机器手动重启服务'
    await executor.scan()
    expect(github.state.pr).toMatchObject({ merged: true })
    const { messages } = await call('GET', '/outbox')
    expect(messages.map((item: any) => item.text)).toEqual(['【acme #7】**已上线，还有一步要你做**（加个 /ping）\n\n'
      + '已合并并上线，线上版本 merge-o；还有一步要你做：这次合并改了数据库的写法：先备份数据库，再到线上机器手动重启服务：https://github.com/owner/app/pull/7'])
    expect(messages[0]).toMatchObject({ pr: 'owner/app#7', tone: 'failure' })
  })

  it('这次交付出了版本：上线通知带上版本号', async () => {
    const { executor, call, github, workRoot, versions } = await setup()
    await call('POST', '/projects', { host: 'mac', projects: [{ name: 'acme', description: 'd', path: '/repos/acme', repo: 'owner/app', delivery: true }] })
    mkdirSync(join(workRoot, 'deliver', 'app'), { recursive: true })
    writeFileSync(join(workRoot, 'deliver', 'app', 'package.json'), '{\n  "name": "app",\n  "version": "0.3.5"\n}\n')
    Object.assign(versions, { tags: 'tag0\trefs/tags/v0.3.5\n', log: 'feat: add /ping (#7)\0' })
    await executor.scan()
    expect(github.state.pr).toMatchObject({ merged: true })
    const { messages } = await call('GET', '/outbox')
    expect(messages.map((item: any) => item.text)).toEqual(['【acme #7】**已上线**（加个 /ping）\n\n已合并并上线，线上版本 release，版本号 0.4.0：https://github.com/owner/app/pull/7'])
  })

  it('herdr 里别的会话派的活：PR 上线后执行方把汇总发进派活的会话，你的通知照旧', async () => {
    const { executor, github, alma, handoff, call } = await setup()
    alma.chats.set('hc:t37', { pane_id: 'hc:t37', agent: 'claude', status: 'idle', cwd: '/p', folder: '/p', ticket: '', screen: '' })
    const at = new Date().toISOString(), deadline = new Date(Date.now() + 7200_000).toISOString()
    saveShipment({ id: 'owner/app#feature/ping', repo: 'owner/app', branch: 'feature/ping', pr: 7, url: 'https://github.com/owner/app/pull/7', worker: 't3c', dispatcher: 't37', at, deadline, state: 'waiting' }, handoff)
    await executor.scan()
    expect(github.state.pr).toMatchObject({ merged: true })
    expect(alma.tasks.filter(task => task.pane === 'hc:t37').map(task => task.text)).toEqual([expect.stringContaining('owner/app PR #7：已上线，线上版本 merge-o')])
    expect((await call('GET', '/outbox')).messages).toHaveLength(1)
  })

  it('只改了文档的 PR：合并后告诉你“已合并、跟下一次发布上线”，不说已上线，也不发布', async () => {
    const { executor, call, github, shells } = await setup()
    github.state.pr.files = ['CHANGELOG.md']
    await executor.scan()
    expect(shells.filter(command => command === './scripts/deploy.sh')).toEqual([])
    const texts = (await call('GET', '/outbox')).messages.map((item: any) => item.text)
    expect(texts).toEqual(['【acme #7】**已合并**（加个 /ping）\n\n已合并，只改了文档或项目配置，跟下一次发布一起上线：https://github.com/owner/app/pull/7'])
    await executor.scan()
    expect(shells.filter(command => command === './scripts/deploy.sh')).toEqual([])
  })

  it('定时查 GitHub 时顺带查绕过交付：没走审查就合进 main 的 PR 经 Alma 告诉你，只说一次', async () => {
    const { executor, call, github, hub } = await setup()
    github.state.pr.draft = true
    github.state.closed.push({ number: 9, title: '手动合的', html_url: 'https://github.com/owner/app/pull/9', merged_at: new Date().toISOString(), head: { sha: 'manual' } })
    await executor.scan()
    await executor.scan()
    const { messages } = await call('GET', '/outbox')
    expect(messages.map((item: any) => item.text)).toEqual([expect.stringContaining('**PR 没走交付就合并了**（手动合的）')])
    expect(hub.prCards.get('owner/app#9')).toMatchObject({ project: 'acme', title: '手动合的', url: 'https://github.com/owner/app/pull/9', status: 'PR 没走交付就合并了', tone: 'warning' })
  })

  it('你自己开的 PR 交付到哪一步就报到哪一步：飞书主卡照着换，带着 PR 说明；结果通知也带着状态', async () => {
    const { executor, github, hub } = await setup()
    github.state.files.set('.bruma/delivery.yml', 'check: test\npublish: ./scripts/deploy.sh\nhealth: ssh hub-host curl -fsS http://127.0.0.1:4600/health\n')
    const seen: string[] = []
    hub.prChanged = pr => { const card = hub.prCards.get(pr)!; seen.push(`${card.status}|${card.tone}`) }
    await executor.scan()
    expect(seen).toEqual(['交付中：检查|info', '交付中：审查第 1 轮|info', '交付中：合并|info', '交付中：发布|info', '交付中：核对线上版本|info', '已上线|success'])
    expect(hub.prCards.get('owner/app#7')).toEqual({ project: 'acme', title: '加个 /ping', url: 'https://github.com/owner/app/pull/7', branch: 'feature/ping', summary: '加了 /ping',
      status: '已上线', tone: 'success', at: expect.any(String) })
  })

  it('关掉、没合并的 PR：开过主卡的报成已关闭（灰的），没开过的不开；同一个只报一次', async () => {
    const { executor, github, hub } = await setup()
    github.state.pr.draft = true
    const closed = (number: number) => ({ number, title: `不要了 ${number}`, html_url: `https://github.com/owner/app/pull/${number}`, merged_at: null, closed_at: new Date().toISOString(), head: { sha: `h${number}` } })
    github.state.closed.push(closed(9), closed(10))
    hub.trackPr('owner/app#9', { project: 'acme', title: '不要了 9', url: 'https://github.com/owner/app/pull/9', status: 'PR 审查没过', summary: '说明' }, 'warning')
    const changed: string[] = []
    hub.prChanged = pr => { changed.push(pr) }
    await executor.scan()
    await executor.scan()
    expect([changed, hub.prCards.get('owner/app#9'), hub.prCards.get('owner/app#10')]).toEqual([['owner/app#9'],
      expect.objectContaining({ status: '已关闭，没合并', tone: 'muted', title: '不要了 9' }), undefined])
  })

  it('你自己开的 PR 检查没过：通知带上真正没过的测试和完整日志位置（和交给修的会话的同一份），不是日志噪声', async () => {
    const { executor, call, github, outage, workRoot, handoff } = await setup()
    github.state.files.set('.bruma/delivery.yml', 'check: test\n')
    const logFile = join(workRoot, 'run.log')
    const { log, screen } = noisyBoxciRun(logFile)
    writeFileSync(logFile, log)
    outage.check = { code: 1, output: screen }
    await executor.scan()
    const { messages } = await call('GET', '/outbox')
    expect(messages).toHaveLength(1)
    const text = loadReturn('owner/app', 7, handoff)!.detail
    expect(messages[0].text).toBe(`【acme #7】**PR 检查没过，已转成草稿**（加个 /ping）\n\n${text}\n\n修好推到同一个分支，会自动转回正式 PR、重新交付：https://github.com/owner/app/pull/7`)
    expect(text).toContain('```\n--- FAIL: TestOrderTotalsRoundDown (0.01s)')
    expect(text).toContain('FAIL example.com/app/internal/service 220.329s')
    expect(text).toContain(`完整日志：\`${logFile}\``)
    expect(text).not.toContain('CacheWarm')
    expect(text.length).toBeLessThan(2500)
  })

  it('你自己开的 PR 审查没过：转成草稿、贴上打回的标签，告诉你一声（带上意见）；同一个头提交不再重审；推了新提交自动转回正式、重审', async () => {
    const { executor, call, codex, github, git, workRoot, handoff } = await setup()
    codex.reviews.push('{"findings":[{"title":"app.js:3 少了错误处理","text":"上游挂了就 500"}]}')
    await executor.scan()
    expect(github.state.pr).toMatchObject({ draft: true, labels: [{ name: '打回待修' }] })
    const { messages } = await call('GET', '/outbox')
    expect(messages).toHaveLength(1)
    const detail = loadReturn('owner/app', 7, handoff)!.detail
    expect(detail).toContain('app.js:3 少了错误处理')
    expect(messages[0].text).toBe(`【acme #7】**PR 审查没过，已转成草稿**（加个 /ping）\n\n${detail}\n\n修好推到同一个分支，会自动转回正式 PR、重新交付：https://github.com/owner/app/pull/7`)
    expect(messages[0]).toMatchObject({ pr: 'owner/app#7', tone: 'warning' })
    // 没有推送记录、分支也没在本机检出：在工作目录下给它开 worktree，新开会话来修。
    expect(git).toContainEqual(['git', '-C', '/repos/acme', 'worktree', 'add', '-b', 'feature/ping', join(workRoot, 'pr-app-7'), 'origin/feature/ping'])
    await executor.scan()
    expect(codex.jobs).toHaveLength(1)

    github.state.pr.head.sha = 'head2'
    await executor.scan()
    expect(codex.jobs).toHaveLength(2)
    expect(github.state.pr).toMatchObject({ merged: true, draft: false, labels: [] })
  })

  it('打回交给开 PR 的会话：它还在跑就等它自己接手，不开 herdr；10 分钟没接手提醒你一次；它不在跑了改在 herdr 里续上它（在会话开始的目录），发进意见，只交一次', async () => {
    const clock = { now: Date.now() }
    const { executor, call, codex, alma, handoff, github, live } = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    const start = mkdtempSync(join(tmpdir(), 'bruma-start-'))
    const transcript = join(handoff, 's-1.jsonl')
    writeFileSync(transcript, `${JSON.stringify({ type: 'summary' })}\n${JSON.stringify({ type: 'user', cwd: start })}\n`)
    notePush({ repo: 'owner/app', branch: 'feature/ping', agent: 'claude', session: 's-1', transcript, cwd: '/repos/acme-wt', host: 'mac', at: '2026-11-19T03:00:00Z' }, handoff)
    live.sessions = [{ sessionId: 's-1', status: 'idle' }]
    codex.reviews.push('{"findings":[{"title":"CHANGELOG.md:42 别点名上游","text":"只写用户感知到的"}]}')
    await executor.scan()
    expect(alma.opened).toEqual([])
    expect(loadReturn('owner/app', 7, handoff)).toMatchObject({ route: 'hook', owner: { session: 's-1' } })
    expect(loadReturn('owner/app', 7, handoff)?.told).toBeUndefined()
    const [first] = (await call('GET', '/outbox')).messages
    expect(first.text).toBe(`【acme #7】**PR 审查没过，已转成草稿**（加个 /ping）\n\n${loadReturn('owner/app', 7, handoff)!.detail}\n\n修好推到同一个分支，会自动转回正式 PR、重新交付：https://github.com/owner/app/pull/7`)
    const said = async () => (await call('GET', '/outbox')).messages.map((item: any) => item.text) as string[]

    await executor.follow()
    expect(alma.opened).toEqual([])
    expect(await said()).toHaveLength(1)
    // 10 分钟还没交出去（它没在等打回）：提醒你跟它说一句，只提醒一次；它还在跑，照旧不在 herdr 里另起一个。
    clock.now += 11 * 60_000
    await executor.follow()
    await executor.follow()
    expect(alma.opened).toEqual([])
    expect(await said()).toHaveLength(2)
    expect((await said())[1]).toBe('【acme #7】**打回的 PR 等原会话接手**（加个 /ping）\n\n原会话还开着，但 10 分钟了还没接手意见；在桌面上跟它说一句，它就会接着修。\n\nhttps://github.com/owner/app/pull/7')
    // 桌面端把它暂停了：不在跑了，在 herdr 里续上它。
    live.sessions = []
    await executor.follow()
    expect(alma.opened).toEqual([{ cwd: start, agent: 'claude', folder: start, labels: { [SESSION_LABEL]: 'claude:s-1' }, args: ['--resume', 's-1'] }])
    expect(alma.tasks.at(-1).text).toContain('你开的 PR https://github.com/owner/app/pull/7（owner/app，分支 feature/ping）审查没过，已经转成草稿')
    expect(alma.tasks.at(-1).text).toContain('CHANGELOG.md:42 别点名上游')
    expect(alma.tasks.at(-1).text).toContain('到 /repos/acme-wt 的 feature/ping 分支上修')
    expect(loadReturn('owner/app', 7, handoff)).toMatchObject({ route: 'resume', told: { via: 'herdr' } })
    const notices = (await call('GET', '/outbox')).messages.map((item: any) => item.text)
    expect(notices.at(-1)).toBe('【acme #7】**打回的 PR 改在 herdr 里修**（加个 /ping）\n\n原会话已在 herdr 里续上来修，回桌面接着聊之前先看一眼它修到哪了。\n\nhttps://github.com/owner/app/pull/7')
    await executor.follow()
    expect(alma.tasks).toHaveLength(1)
    // 修好推了新提交：又来交付时，上回的交接作废，不会再把旧意见交给会话。
    github.state.pr.head.sha = 'head2'
    await executor.scan()
    expect(loadReturn('owner/app', 7, handoff)).toBeUndefined()
  })

  it('开 PR 的会话不在跑了：打回当场在 herdr 里续上它；Codex 开的直接续；推送记录是别的机器的不算', async () => {
    const { executor, codex, alma, handoff } = await setup(undefined, '', '', 'ready')
    const start = mkdtempSync(join(tmpdir(), 'bruma-start-'))
    const transcript = join(handoff, 's-2.jsonl')
    writeFileSync(transcript, `${JSON.stringify({ cwd: start })}\n`)
    notePush({ repo: 'owner/app', branch: 'feature/ping', agent: 'claude', session: 's-2', transcript, cwd: start, host: 'mac', at: '2026-11-19T03:00:00Z' }, handoff)
    codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await executor.scan()
    expect(alma.opened).toMatchObject([{ cwd: start, args: ['--resume', 's-2'] }])

    const other = await setup(undefined, '', '', 'ready')
    const where = mkdtempSync(join(tmpdir(), 'bruma-codex-'))
    notePush({ repo: 'owner/app', branch: 'feature/ping', agent: 'codex', session: 't-9', cwd: where, host: 'mac', at: '2026-11-19T03:00:00Z' }, other.handoff)
    other.codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await other.executor.scan()
    expect(other.alma.opened).toMatchObject([{ cwd: where, agent: 'codex', args: ['resume', 't-9'] }])

    const away = await setup(undefined, '', '', 'ready')
    notePush({ repo: 'owner/app', branch: 'feature/ping', agent: 'codex', session: 't-9', cwd: where, host: 'studio', at: '2026-11-19T03:00:00Z' }, away.handoff)
    away.checkouts.list = 'worktree /repos/acme\nHEAD aaa\nbranch refs/heads/main\n\nworktree /repos/acme-ping\nHEAD bbb\nbranch refs/heads/feature/ping\n'
    away.codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await away.executor.scan()
    expect(away.alma.opened).toMatchObject([{ cwd: '/repos/acme-ping', agent: 'claude', folder: '/repos/acme', args: [] }])
  })

  it('找不到开 PR 的会话：在这条分支检出的目录新开 Claude Code 会话来修；再打回接着用它；PR 不开着了就丢掉交接、收掉这个会话', async () => {
    const { executor, call, codex, alma, github, handoff, checkouts } = await setup(undefined, '', '', 'ready')
    checkouts.list = 'worktree /repos/acme\nHEAD aaa\nbranch refs/heads/main\n\nworktree /repos/acme-ping\nHEAD bbb\nbranch refs/heads/feature/ping\n'
    codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await executor.scan()
    expect(alma.opened).toEqual([{ cwd: '/repos/acme-ping', agent: 'claude', folder: '/repos/acme', labels: { [RETURN_LABEL]: 'owner/app#7' }, args: [] }])
    expect(alma.tasks[0].text).toContain('到 /repos/acme-ping 的 feature/ping 分支上修')

    github.state.pr.head.sha = 'head2'
    alma.chats.get(alma.tasks[0].pane)!.status = 'idle'
    codex.reviews.push('{"findings":[{"title":"测试还是没过","text":"再看看"}]}')
    await executor.scan()
    expect(alma.opened).toHaveLength(1)
    expect(alma.tasks).toHaveLength(2)
    expect(alma.tasks[1].text).toContain('测试还是没过')

    github.state.pr.state = 'closed'
    await executor.scan()
    expect(loadReturn('owner/app', 7, handoff)).toBeUndefined()
    expect(alma.closed).toEqual([alma.tasks[0].pane])
  })

  it('新开的修复会话停在信任确认上（你自己的目录不替你选）：不往里发意见，明说等你点；你点了信任，下一分钟才把意见交给它', async () => {
    const { executor, call, codex, alma, handoff, checkouts } = await setup()
    checkouts.list = 'worktree /repos/acme\nHEAD aaa\nbranch refs/heads/main\n\nworktree /repos/acme-ping\nHEAD bbb\nbranch refs/heads/feature/ping\n'
    codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await executor.scan()
    const pane = [...alma.chats.keys()][0]!
    const said = async () => (await call('GET', '/outbox')).messages.map((item: any) => item.text) as string[]
    expect((await said())[0]).toBe(`【acme #7】**PR 审查没过，已转成草稿**（加个 /ping）\n\n${loadReturn('owner/app', 7, handoff)!.detail}\n\n修复会话 ${pane} 停在“是否信任这个目录”上，在 Alma 的 Herdr 里打开它选信任。\n\n修好推到同一个分支，会自动转回正式 PR、重新交付：https://github.com/owner/app/pull/7`)
    // 之后每分钟重试：会话还停在确认上，不发字（发了会把“不信任，退出”选上）、不记成已交、不另开会话、不重复通知。
    await executor.follow()
    await executor.follow()
    expect(alma.tasks).toEqual([])
    expect(alma.chats.get(pane)!.agent).toBe('claude')
    expect(alma.opened).toHaveLength(1)
    expect(loadReturn('owner/app', 7, handoff)!.told).toBeUndefined()
    expect(await said()).toHaveLength(1)
    // 你在会话里选了信任。
    await alma.herdr.keys(pane, ['down', 'enter'])
    await executor.follow()
    expect(alma.tasks.map(task => task.pane)).toEqual([pane])
    expect(loadReturn('owner/app', 7, handoff)).toMatchObject({ told: { via: 'herdr' }, pane })
  })

  it('本机 claude 命令没登录：不在 herdr 里起 Claude Code、不发意见、不记成已交，明说去登录、只说一次；登好后下一分钟交给它；原会话只是暂停了的照旧等 hook；Codex 的照常续', async () => {
    const { executor, call, codex, alma, handoff, checkouts, live } = await setup(undefined, '', '', 'ready')
    checkouts.list = 'worktree /repos/acme\nHEAD aaa\nbranch refs/heads/main\n\nworktree /repos/acme-ping\nHEAD bbb\nbranch refs/heads/feature/ping\n'
    live.loggedIn = false
    codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await executor.scan()
    const said = async () => (await call('GET', '/outbox')).messages.map((item: any) => item.text) as string[]
    expect(alma.opened).toEqual([])
    expect(alma.tasks).toEqual([])
    expect(loadReturn('owner/app', 7, handoff)!.told).toBeUndefined()
    expect((await said())[0]).toBe(`【acme #7】**PR 审查没过，已转成草稿**（加个 /ping）\n\n${loadReturn('owner/app', 7, handoff)!.detail}\n\n本机的 claude 命令没登录，意见还没交；在终端跑 \`claude auth login\`。\n\n修好推到同一个分支，会自动转回正式 PR、重新交付：https://github.com/owner/app/pull/7`)
    await executor.follow()
    await executor.follow()
    expect(alma.opened).toEqual([])
    expect(await said()).toHaveLength(1)
    // 你登录了。
    live.loggedIn = true
    await executor.follow()
    expect(alma.opened).toHaveLength(1)
    expect(alma.tasks).toHaveLength(1)
    expect(loadReturn('owner/app', 7, handoff)).toMatchObject({ told: { via: 'herdr' } })

    // 开 PR 的会话被桌面端暂停了：没登录就不改交法，你在桌面上跟它说一句它照样收得到。
    const paused = await setup(undefined, '', '', 'ready')
    const start = mkdtempSync(join(tmpdir(), 'bruma-start-'))
    const transcript = join(paused.handoff, 's-3.jsonl')
    writeFileSync(transcript, `${JSON.stringify({ cwd: start })}\n`)
    notePush({ repo: 'owner/app', branch: 'feature/ping', agent: 'claude', session: 's-3', transcript, cwd: start, host: 'mac', at: '2026-11-19T03:00:00Z' }, paused.handoff)
    paused.live.loggedIn = false
    paused.codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await paused.executor.scan()
    expect(paused.alma.opened).toEqual([])
    expect(loadReturn('owner/app', 7, paused.handoff)).toMatchObject({ route: 'hook' })
    expect(loadReturn('owner/app', 7, paused.handoff)!.told).toBeUndefined()
    expect((await paused.call('GET', '/outbox')).messages[0].text).toContain('在终端跑 `claude auth login`，或者在桌面上跟原会话说一句。')

    // Codex 开的用不着 claude 的登录。
    const other = await setup(undefined, '', '', 'ready')
    notePush({ repo: 'owner/app', branch: 'feature/ping', agent: 'codex', session: 't-9', cwd: start, host: 'mac', at: '2026-11-19T03:00:00Z' }, other.handoff)
    other.live.loggedIn = false
    other.codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await other.executor.scan()
    expect(other.alma.opened).toMatchObject([{ agent: 'codex', args: ['resume', 't-9'] }])
  })

  it('同一条打回同时交两次（打回当场和每分钟的重试撞上）：只开一个会话、只发一次', async () => {
    const { executor, alma, handoff, checkouts } = await setup(undefined, '', '', 'ready')
    checkouts.list = 'worktree /repos/acme-ping\nHEAD bbb\nbranch refs/heads/feature/ping\n'
    saveReturn({ repo: 'owner/app', number: 7, url: 'https://github.com/owner/app/pull/7', title: '加个 /ping', branch: 'feature/ping', stage: 'review', detail: '少了测试', at: new Date().toISOString(),
      route: 'fresh', local: '/repos/acme' }, handoff)
    await Promise.all([executor.follow(), executor.follow()])
    expect(alma.opened).toHaveLength(1)
    expect(alma.tasks).toHaveLength(1)
  })

  it('审查轮数用完、交给你了（升级前交的也一样，手上没有带按钮的卡片）：不催“还没人改”、不开修复会话，每天提醒一次等你放行、带放行按钮；你放行了，头提交没变就把审查标成通过，这一轮接着合并发布、不再审', async () => {
    const clock = { now: Date.now() }
    const { executor, call, github, codex, hub, alma } = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    github.state.statuses.set('head1', [{ context: 'bruma/review', state: 'failure', description: '审查已经 3 轮没通过，交给人', created_at: new Date(clock.now).toISOString() }])
    const texts = async () => (await call('GET', '/outbox')).messages.map((item: any) => item.text) as string[]
    clock.now += 30 * 3600_000
    await executor.scan()
    const waiting = '【acme #7】**PR 审查 3 轮没通过，30 小时了还在等你放行**（加个 /ping）\n\nhttps://github.com/owner/app/pull/7'
    expect((await call('GET', '/outbox')).messages).toEqual([expect.objectContaining({ text: waiting, pr: 'owner/app#7', tone: 'failure', approve: 'head1' })])
    expect([github.state.pr.merged, alma.opened, alma.tasks]).toEqual([false, [], []])
    await executor.scan()
    expect(await texts()).toEqual([waiting])
    hub.approvals.save({ pr: 'owner/app#7', head: 'head1', at: new Date().toISOString() })
    await executor.scan()
    expect(github.state.statuses.get('head1')!.find(item => item.context === 'bruma/review')).toMatchObject({ state: 'success', description: '已在飞书放行' })
    expect(github.state.pr).toMatchObject({ merged: true })
    expect([codex.jobs, hub.approvals.list()]).toEqual([[], []])
    expect(await texts()).toEqual([waiting, expect.stringContaining('**已上线**')])
  })
  it('审查轮数用完：通知要你动手（红、@你），带上头提交好放“放行合并”按钮；推了新提交又判成用完，另发一条', async () => {
    const { executor, call, github, codex } = await setup(undefined, '', '', 'ready')
    for (const head of ['h1', 'h2', 'h3']) github.state.comments.push(`<!-- bruma:review -->\n审查第 1 轮没通过\n\n<!-- bruma:head ${head} -->`)
    await executor.scan()
    const stuck = async () => (await call('GET', '/outbox')).messages.filter((item: any) => item.text.includes('轮还没通过'))
    expect(await stuck()).toEqual([expect.objectContaining({ pr: 'owner/app#7', tone: 'failure', approve: 'head1' })])
    github.state.pr.head.sha = 'head2'
    await executor.scan()
    expect((await stuck()).map((item: any) => item.approve)).toEqual(['head1', 'head2'])
    expect(codex.jobs).toEqual([])
  })
  it('放行之后又推了新提交：这次放行不算、告诉你一声，审查状态不动', async () => {
    const { executor, call, github, hub } = await setup(undefined, '', '', 'ready')
    github.state.pr.head.sha = 'head2'
    github.state.statuses.set('head2', [{ context: 'bruma/review', state: 'failure', description: '审查已经 3 轮没通过，交给人', created_at: new Date().toISOString() }])
    hub.approvals.save({ pr: 'owner/app#7', head: 'head1', at: new Date().toISOString() })
    await executor.scan()
    expect([github.state.statuses.get('head1'), github.state.statuses.get('head2')!.length, github.state.pr.merged, hub.approvals.list()]).toEqual([undefined, 1, false, []])
    expect((await call('GET', '/outbox')).messages).toEqual([expect.objectContaining({ text: expect.stringContaining('**放行没用上：放行之后又推了新提交**'), pr: 'owner/app#7', tone: 'warning' })])
  })

  it.each([false, true])('争议裁决交付失败=%s 时按结果结算或保留审批', async retryable => {
    const { executor, github, hub, git, logs } = await setup(undefined, '', '', 'ready', {
      evaluate: [{ env: 'EVAL_KEY', model: 'evaluator' }],
      evaluationBox: 'worker',
      judge: async () => JSON.stringify({ files: [{ path: 'tests/eval/test_pr7_ping.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_ping.spec.ts', name: 'ping', kind: 'acceptance', scenario: 'ping', expect: '200' }], gaps: [] }),
      shell: async (command, options) => {
        if (!command.startsWith('boxci run eval')) return { code: 0, output: '' }
        const artifact = join(options.cwd, 'eval.xml')
        writeFileSync(artifact, '<testsuite><testcase classname="tests.eval" name="ping"><failure>still fails</failure></testcase></testsuite>')
        return { code: 0, output: '产物 ' + artifact }
      },
      run: async (command, args) => {
        if (command === 'gh') return await github.gh(args)
        git.push([command, ...args])
        if (args.includes('rev-parse') && args.includes('HEAD^')) return 'head1\n'
        if (args.includes('git/ref/heads/feature/ping')) return JSON.stringify({ object: { sha: 'head1' } })
        if (args.includes('merge-base')) return ''
        if (args.includes('ls-files') && args.includes('-u')) return '100644 abcdef 1\tsrc/app.ts\n'
        if (args.includes('rev-parse') && args.some(arg => arg.includes('refs/bruma/pr/7'))) return 'head1\n'
        if (args.includes('merge') && args.includes('--no-commit')) throw new Error('CONFLICT (content): Merge conflict in src/app.ts')
        if (args.includes('origin/HEAD')) return 'origin/main\n'
        if (args.includes('ls-remote')) return ''
        if (args.includes('for-each-ref')) return ''
        return ''
      },
    })
    github.state.files.delete('.bruma/delivery.yml')
    github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test], eval: [npm run eval]}\ndelivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}\n')
    const gh = github.gh
    let statusFailure = retryable
    github.gh = async args => {
      if (args.some(arg => arg.includes('git/ref/heads/feature/ping'))) return JSON.stringify({ object: { sha: 'head1' } })
      if (statusFailure && args.some(arg => arg.includes('statuses/head1'))) {
        statusFailure = false
        throw new Error('temporary GitHub failure')
      }
      return gh(args)
    }
    hub.approvals.save({ pr: 'owner/app#7', head: 'head1', reason: 'evaluator-dispute', decision: 'uphold', evalRef: 'refs/bruma/eval/7', testId: 'tests/eval/test_pr7_ping.spec.ts::ping', at: new Date().toISOString() })

    await executor.scan()

    expect(git, JSON.stringify(logs)).not.toEqual([])
    expect(hub.approvals.list(), logs.join('\n')).toHaveLength(retryable ? 1 : 0)
    const mergeAttempts = git.filter(args => args.includes('merge') && args.includes('--no-commit')).length
    await executor.scan()
    expect(git.filter(args => args.includes('merge') && args.includes('--no-commit'))).toHaveLength(mergeAttempts + (retryable ? 1 : 0))
    expect(hub.approvals.list()).toEqual([])
  })

  it('提醒前先看修复会话还在不在：在就带上会话编号；不在了就如实说、重新开一个把意见再交一次', async () => {
    const clock = { now: Date.now() }
    const { executor, call, codex, alma, handoff, checkouts } = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    checkouts.list = 'worktree /repos/acme-ping\nHEAD bbb\nbranch refs/heads/feature/ping\n'
    codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await executor.scan()
    const first = alma.tasks[0].pane as string
    const stale = async () => (await call('GET', '/outbox')).messages.map((item: any) => item.text).filter((text: string) => text.includes('还没人改')) as string[]
    clock.now = Date.now() + 4 * 3600_000
    await executor.scan()
    expect((await stale())[0]).toBe(`【acme #7】**打回的 PR 4 小时还没人改**（加个 /ping）\n\n已在 herdr 新开会话修（${first}）。\n\nhttps://github.com/owner/app/pull/7`)
    // 要你动手的：红色、飞书上 @你。
    expect((await call('GET', '/outbox')).messages.find((item: any) => item.text.includes('还没人改'))).toMatchObject({ pr: 'owner/app#7', tone: 'failure' })
    expect(alma.opened).toHaveLength(1)
    // 会话没了（退出了、herdr 重启过）。
    alma.chats.delete(first)
    clock.now += 24 * 3600_000
    await executor.scan()
    const second = alma.tasks[1].pane as string
    expect(second).not.toBe(first)
    expect((await stale())[1]).toContain(`上次的修复会话不在了，已重新交给会话 ${second}。`)
    expect(alma.tasks[1].text).toContain('少了测试')
    expect(loadReturn('owner/app', 7, handoff)).toMatchObject({ told: { via: 'herdr' }, pane: second })

    // 收下意见的那个会话没了，但同一个 PR 还有另一个修复会话活着：不能因为“有会话活着”就照旧说，要说没了的是哪个、把意见交给还在的。
    const third = await alma.herdr.open({ cwd: '/repos/acme-ping', agent: 'claude', folder: '/repos/acme', labels: { [RETURN_LABEL]: 'owner/app#7' } })
    alma.chats.delete(second)
    clock.now += 24 * 3600_000
    await executor.scan()
    expect((await stale())[2]).toContain(`上次的修复会话不在了，已重新交给会话 ${third}。`)
    expect(alma.tasks.map(task => task.pane)).toEqual([first, second, third])
    expect(alma.opened).toHaveLength(3)
  })

  it('续上的原会话也核对：它不在了就如实说，重新续上再交一次', async () => {
    const clock = { now: Date.now() }
    const { executor, call, codex, alma, handoff } = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    const where = mkdtempSync(join(tmpdir(), 'bruma-codex-'))
    notePush({ repo: 'owner/app', branch: 'feature/ping', agent: 'codex', session: 't-9', cwd: where, host: 'mac', at: '2026-11-19T03:00:00Z' }, handoff)
    codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await executor.scan()
    const first = alma.tasks[0].pane as string
    expect(loadReturn('owner/app', 7, handoff)).toMatchObject({ route: 'resume', told: { via: 'herdr' }, pane: first })
    const stale = async () => (await call('GET', '/outbox')).messages.map((item: any) => item.text).filter((text: string) => text.includes('还没人改')) as string[]
    clock.now = Date.now() + 4 * 3600_000
    await executor.scan()
    expect((await stale())[0]).toContain('已在 herdr 里续上来修')
    expect(alma.tasks).toHaveLength(1)
    alma.chats.delete(first)
    clock.now += 24 * 3600_000
    await executor.scan()
    const second = alma.tasks[1].pane as string
    expect((await stale())[1]).toContain(`上次的修复会话不在了，已重新交给会话 ${second}。`)
    expect((await stale())[1]).not.toContain('已在 herdr 里续上来修')
    expect(alma.opened.at(-1)).toMatchObject({ cwd: where, agent: 'codex', args: ['resume', 't-9'] })
  })

  it('升级前留下的交接记录没记会话编号：核对不了就不照旧说“已交给会话”，如实说并再交一次；新开的和续上的都一样', async () => {
    const stale = async (call: any) => (await call('GET', '/outbox')).messages.map((item: any) => item.text).filter((text: string) => text.includes('还没人改')) as string[]
    const legacy = (handoff: string) => { const { pane: _pane, ...old } = loadReturn('owner/app', 7, handoff)!; saveReturn(old, handoff) }

    // 新开的：收件会话早没了，同一个 PR 另有一个带标签的会话活着——老办法看“有会话活着”会照旧说。
    const clock = { now: Date.now() }
    const fresh = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    fresh.checkouts.list = 'worktree /repos/acme-ping\nHEAD bbb\nbranch refs/heads/feature/ping\n'
    fresh.codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await fresh.executor.scan()
    const received = fresh.alma.tasks[0].pane as string
    const other = await fresh.alma.herdr.open({ cwd: '/repos/acme-ping', agent: 'claude', folder: '/repos/acme', labels: { [RETURN_LABEL]: 'owner/app#7' } })
    fresh.alma.chats.delete(received)
    legacy(fresh.handoff)
    clock.now = Date.now() + 4 * 3600_000
    await fresh.executor.scan()
    expect((await stale(fresh.call))[0]).toContain(`上次的修复会话核对不了还在不在，已重新交给会话 ${other}。`)
    expect((await stale(fresh.call))[0]).not.toContain('已在 herdr 新开一个 Claude Code 会话')
    expect(fresh.alma.tasks.map(task => task.pane)).toEqual([received, other])
    expect(loadReturn('owner/app', 7, fresh.handoff)).toMatchObject({ told: { via: 'herdr' }, pane: other })

    // 续上的原会话：会话没了，老办法无从核对、照旧说“已在 herdr 里续上来修”。
    const time = { now: Date.now() }
    const resumed = await setup(undefined, '', '', 'ready', { now: () => time.now })
    const where = mkdtempSync(join(tmpdir(), 'bruma-codex-'))
    notePush({ repo: 'owner/app', branch: 'feature/ping', agent: 'codex', session: 't-9', cwd: where, host: 'mac', at: '2026-11-19T03:00:00Z' }, resumed.handoff)
    resumed.codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await resumed.executor.scan()
    resumed.alma.chats.delete(resumed.alma.tasks[0].pane)
    legacy(resumed.handoff)
    time.now = Date.now() + 4 * 3600_000
    await resumed.executor.scan()
    const again = resumed.alma.tasks[1].pane as string
    expect((await stale(resumed.call))[0]).toContain(`上次的修复会话核对不了还在不在，已重新交给会话 ${again}。`)
    expect((await stale(resumed.call))[0]).not.toContain('已在 herdr 里续上来修')
    expect(loadReturn('owner/app', 7, resumed.handoff)).toMatchObject({ told: { via: 'herdr' }, pane: again })
  })

  it('herdr 里别的会话派的活直接合入：发布核对后执行方把汇总发进派活的会话', async () => {
    const made = await setup()
    made.github.state.pr.state = 'closed'
    const hourAgo = new Date(Date.now() - 3600_000).toISOString()
    made.github.state.pushed.push({ sha: 'ship333', message: 'fix: 小改动', author: 'me', date: hourAgo })
    made.github.state.main.push('ship333')
    made.github.state.statuses.set('ship333', [{ context: 'bruma/lane', state: 'success', description: '直通：小改动' }, { context: 'bruma/check', state: 'success', description: '' }])
    made.alma.chats.set('hc:t37', { pane_id: 'hc:t37', agent: 'claude', status: 'idle', cwd: '/p', folder: '/p', ticket: '', screen: '' })
    saveShipment({ id: 'owner/app@ship333', repo: 'owner/app', branch: 'fix/small', commit: 'ship333', worker: 't3c', dispatcher: 't37', at: hourAgo, deadline: new Date(Date.now() + 3600_000).toISOString(), state: 'waiting' }, made.handoff)
    await made.executor.scan()
    expect(made.alma.tasks.filter(task => task.pane === 'hc:t37').map(task => task.text)).toEqual([expect.stringContaining('owner/app 直接合入 ship333：已上线')])
  })

  it('bruma ship 直接合入的小改动：定时查时发布、核对线上版本，上线通知一次；没有 ship 记录的不发、照样当绕过告诉你', async () => {
    const ok = (context: string) => ({ context, state: 'success', description: context === 'bruma/lane' ? '直通：小改动：1 个文件 4 行，没碰关键路径' : '' })
    const old = new Date(Date.now() - 3 * 24 * 3600_000).toISOString()
    const hourAgo = new Date(Date.now() - 3600_000).toISOString()
    const deploys = (shells: string[]) => shells.filter(command => command === './scripts/deploy.sh').length
    const direct = async () => { const made = await setup(); made.github.state.pr.state = 'closed'; return made }

    const raw = await direct()
    raw.github.state.pushed.push({ sha: 'raw1111', message: 'fix: 自己推的', author: 'me', date: hourAgo })
    raw.github.state.main.push('raw1111')
    await raw.executor.scan()
    expect(deploys(raw.shells), '没有 ship 的记录：不发布').toBe(0)
    expect(((await raw.call('GET', '/outbox')).messages as any[]).some(item => item.text.includes('没走 PR 直接推进了 main'))).toBe(true)

    const again = await direct()
    again.github.state.pushed.push({ sha: 'ship222', message: 'fix: 小改动\n\n细节', author: 'me', date: hourAgo })
    again.github.state.main.push('ship222')
    again.github.state.statuses.set('ship222', [ok('bruma/lane'), ok('bruma/check')])
    const heard = async () => (await again.call('GET', '/outbox')).messages.map((item: any) => item.text) as string[]
    await again.executor.scan()
    expect(deploys(again.shells)).toBe(1)
    expect(await heard()).toEqual(['【acme】**已上线**（fix: 小改动）\n\n小改动，检查通过后直接合入了 main，线上版本 ship222：https://github.com/owner/app/commit/ship222'])
    await again.executor.scan()
    expect(deploys(again.shells), '上线了不再发').toBe(1)
    expect(await heard()).toHaveLength(1)
  })

  it('直通提交的发布不漏不错：ship 的记录晚到也发（提交再旧也一样）；上面压着多少文档提交都找得到；不越过核对不上的代码提交去发更早的', async () => {
    const ok = (context: string) => ({ context, state: 'success', description: context === 'bruma/lane' ? '直通：小改动：1 个文件 4 行，没碰关键路径' : '' })
    const old = new Date(Date.now() - 3 * 24 * 3600_000).toISOString()
    const deploys = (shells: string[]) => shells.filter(command => command === './scripts/deploy.sh').length
    const direct = async () => { const made = await setup(); made.github.state.pr.state = 'closed'; return made }

    // 提交是三天前写的，今天才 ship 进来；扫描正好撞在推上去、记录还没写完的那一下。
    const late = await direct()
    late.github.state.pushed.push({ sha: 'late111', message: 'fix: 老提交', author: 'me', date: old })
    late.github.state.main.push('late111')
    await late.executor.scan()
    expect(deploys(late.shells)).toBe(0)
    late.github.state.statuses.set('late111', [ok('bruma/lane'), ok('bruma/check')])
    await late.executor.scan()
    expect(deploys(late.shells), '记录补上了，下一轮就发').toBe(1)

    // 小改动上面压了 12 个只改文档的提交，全是三天前的。
    const under = await direct()
    under.github.state.pushed.push({ sha: 'ship333', message: 'fix: 小改动', author: 'me', date: old },
      ...Array.from({ length: 12 }, (_, index) => ({ sha: `doc${index}`, message: 'docs: 说明', author: 'me', date: old, files: ['README.md'] })))
    under.github.state.main.push('ship333', ...Array.from({ length: 12 }, (_, index) => `doc${index}`))
    under.github.state.statuses.set('ship333', [ok('bruma/lane'), ok('bruma/check')])
    await under.executor.scan()
    expect(deploys(under.shells)).toBe(1)
    expect(under.github.state.statuses.get('ship333')![0]).toMatchObject({ context: 'bruma/publish', state: 'success' })

    // 核对得上的小改动上面，有一个没走流程的代码提交（可能已经被人手动发上线了）：不能越过它把线上换回更早的那个。
    const blocked = await direct()
    blocked.github.state.pushed.push({ sha: 'ship444', message: 'fix: 小改动', author: 'me', date: old },
      { sha: 'raw5555', message: 'fix: 没走流程', author: 'me', date: old })
    blocked.github.state.main.push('ship444', 'raw5555')
    blocked.github.state.statuses.set('ship444', [ok('bruma/lane'), ok('bruma/check')])
    await blocked.executor.scan()
    await blocked.executor.scan()
    expect(deploys(blocked.shells)).toBe(0)
  })

  it('没动静的项目不细查（省 GitHub 的接口额度）：先一次查询看所有项目，有新提交才细查并接着盯一阵，每小时兜底细查一遍', async () => {
    const clock = { now: Date.now() }
    const { executor, github } = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    github.state.glance = true
    github.state.pr.state = 'closed'
    /** 跑一轮，返回这一轮细查用了几次接口（不算那一次总的查询）。 */
    const round = async () => { const before = github.calls.length; await executor.scan(); return github.calls.slice(before).filter(args => args[1] !== 'graphql').length }
    // 执行方刚起来：重启前刚推的提交可能还没定下来，所以头一回看到也接着盯 15 分钟。
    expect(await round()).toBeGreaterThan(0)
    clock.now += 10 * 60_000
    expect(await round(), '刚起来，还在盯').toBeGreaterThan(0)
    clock.now += 6 * 60_000
    expect(await round(), '盯够了，没变化：不细查').toBe(0)
    clock.now += 10 * 60_000
    expect(await round()).toBe(0)
    // 推了一个提交：细查，并接着盯 15 分钟（刚推上来的提交要等一会儿才定得了）。
    github.state.pushed.push({ sha: 'new1111', message: 'docs', author: 'me', files: ['README.md'], date: new Date(clock.now).toISOString() })
    github.state.main.push('new1111')
    expect(await round()).toBeGreaterThan(0)
    clock.now += 10 * 60_000
    expect(await round(), '还在盯').toBeGreaterThan(0)
    clock.now += 6 * 60_000
    expect(await round(), '盯够了，又没变化').toBe(0)
    // 一小时没细查过：兜底细查一遍。
    clock.now += 61 * 60_000
    expect(await round()).toBeGreaterThan(0)
    expect(await round()).toBe(0)
  })

  it('有等着交付的 PR 的项目每轮都细查：开着的非草稿 PR、打回待修的草稿；你自己开的草稿不算', async () => {
    const clock = { now: Date.now() }
    const { executor, github, codex } = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    github.state.glance = true
    const round = async () => { const before = github.calls.length; await executor.scan(); return github.calls.slice(before).filter(args => args[1] !== 'graphql').length }
    // 头一轮交付出了错（额度用完，状态写不上）：PR 原样开着，GitHub 上什么都没变。
    const real = github.gh
    github.gh = async args => { if (args.includes('POST') && args.some(arg => arg.includes('/statuses/'))) throw new Error('gh: API rate limit exceeded'); return await real(args) }
    await round()
    expect(github.state.pr).toMatchObject({ draft: false, merged: false })
    github.gh = real
    codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    expect(await round(), '非草稿 PR 还开着：接着交付（审查没过，打回成草稿）').toBeGreaterThan(0)
    expect(github.state.pr).toMatchObject({ draft: true, labels: [{ name: '打回待修' }] })
    // 打回这个变化本身会让它被盯 15 分钟；过了这段还在看，才是因为它等着修。
    await round()
    clock.now += 16 * 60_000
    expect(await round(), '打回待修的草稿：一直看着（到点提醒、推了新提交就重审）').toBeGreaterThan(0)
    // 摘掉标签就是你自己开的草稿：不碰；刚变过接着盯 15 分钟，之后不用细查。
    github.state.pr.labels = []
    expect(await round(), '刚变').toBeGreaterThan(0)
    clock.now += 16 * 60_000
    expect(await round()).toBe(0)
  })

  it('从别人的分叉开的 PR 不算等着交付、也不算动静：开着不为它每轮细查，它推了新提交也不细查', async () => {
    const clock = { now: Date.now() }
    const { executor, github } = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    github.state.glance = true
    github.state.pr.head.repo = { full_name: 'stranger/app' }
    const round = async () => { const before = github.calls.length; await executor.scan(); return github.calls.slice(before).filter(args => args[1] !== 'graphql').length }
    await round()
    clock.now += 16 * 60_000
    expect(await round(), '开着的非草稿 PR 是分叉来的：不细查').toBe(0)
    github.state.pr.head.sha = 'head2'
    expect(await round(), '它推了新提交：不算动静').toBe(0)
  })

  it('发布没成的项目接着盯：到点重试，不因为“没变化”被跳过', async () => {
    const clock = { now: Date.now() }
    const { executor, github, outage, shells } = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    github.state.glance = true
    outage.publish = 2
    await executor.scan()
    expect(github.state.pr.merged, '合并了，发布没成').toBe(true)
    expect(shells.filter(command => command === './scripts/deploy.sh')).toHaveLength(1)
    await executor.scan()
    clock.now += 11 * 60_000
    await executor.scan()
    expect(shells.filter(command => command === './scripts/deploy.sh'), '过了 10 分钟重试，又没成').toHaveLength(2)
    // 离合并已经 22 分钟，过了“刚变过接着盯”的 15 分钟：靠“发布没成接着盯”才轮得到第三次。
    clock.now += 11 * 60_000
    await executor.scan()
    expect(shells.filter(command => command === './scripts/deploy.sh'), '第三次').toHaveLength(3)
  })

  it('bruma ship 直接合入的小改动发布没成也接着盯到重试完；第一次没成和试满时告诉你（带上失败说明）', async () => {
    const clock = { now: Date.now() }
    const { executor, github, outage, shells, call, logs } = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    github.state.glance = true
    github.state.pr.state = 'closed'
    await executor.scan()
    github.state.pushed.push({ sha: 'ship222', message: 'fix: 小改动', author: 'me', date: new Date(clock.now - 3600_000).toISOString() })
    github.state.main.push('ship222')
    github.state.statuses.set('ship222', ['bruma/lane', 'bruma/check'].map(context => ({ context, state: 'success', description: context === 'bruma/lane' ? '直通：小改动：1 个文件 4 行，没碰关键路径' : '' })))
    outage.publish = 3
    const deploys = () => shells.filter(command => command === './scripts/deploy.sh').length
    await executor.scan()
    expect(deploys()).toBe(1)
    const line = logs.find(item => item.startsWith('直接合入的 owner/app@ship222 发布结束：broken：'))!
    const detail = line.slice('直接合入的 owner/app@ship222 发布结束：broken：'.length)
    expect(detail).toContain('超过 45 分钟，已结束')
    expect(((await call('GET', '/outbox')).messages as any[]).map(item => item.text)).toContainEqual(
      `【acme】**小改动已合入 main，但发布失败，10 分钟后自动再试**（fix: 小改动）\n\n${detail}\n\n第 1 次，最多试 3 次。https://github.com/owner/app/commit/ship222`)
    clock.now += 11 * 60_000
    await executor.scan()
    expect(deploys(), '过了 10 分钟重试，又没成').toBe(2)
    clock.now += 11 * 60_000
    await executor.scan()
    expect(deploys(), '离合入 22 分钟了，还在盯：第三次').toBe(3)
    expect(((await call('GET', '/outbox')).messages as any[]).map(item => item.text)).toContainEqual(
      `【acme】**小改动已合入 main，但发布试了 3 次都没成**（fix: 小改动）\n\n${detail}\n\n不再自动重试，你看一眼：https://github.com/owner/app/commit/ship222`)
  })

  it('打回后头提交一直没变：3 小时后经 Alma 提醒一次，当天不再提醒，第二天再提醒', async () => {
    const clock = { now: Date.now() }
    const { executor, call, codex } = await setup(undefined, '', '', 'ready', { now: () => clock.now })
    codex.reviews.push('{"findings":[{"title":"少了测试","text":"补一条"}]}')
    await executor.scan()
    clock.now = Date.now()
    const stale = async () => (await call('GET', '/outbox')).messages.map((item: any) => item.text).filter((text: string) => text.includes('还没人改'))
    clock.now += 2 * 3600_000
    await executor.scan()
    expect(await stale()).toEqual([])
    clock.now += 2 * 3600_000
    await executor.scan()
    await executor.scan()
    expect(await stale()).toHaveLength(1)
    expect((await stale())[0]).toContain('**打回的 PR 4 小时还没人改**（加个 /ping）')
    clock.now += 24 * 3600_000
    await executor.scan()
    expect(await stale()).toHaveLength(2)
  })

  it('中台派的活开的 PR：agent 还没报做完就不交付；报了做完（附链接）后按工单走，意见发回原会话', async () => {
    const { executor, ask, call, codex, github, alma } = await setup()
    const ticket = await ask('给 acme 加个 /ping')
    await executor.take()
    github.state.pr.head.ref = `bruma/${ticket.id.slice(0, 8)}`
    await executor.scan()
    expect(codex.jobs).toEqual([])

    codex.reviews.push('{"findings":[{"title":"app.js:3 少了错误处理","text":"上游挂了就 500"}]}')
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'ready', summary: '加好了，https://github.com/owner/app/pull/7' })
    await executor.scan()
    expect(codex.jobs).toHaveLength(1)
    expect(alma.tasks.at(-1).text).toContain('app.js:3 少了错误处理')
    expect(github.state.pr.draft).toBe(true)
    expect((await call('GET', '/outbox')).messages.filter((item: any) => item.kind === 'reply')).toEqual([])
    // 修到一半推了一次：它还没报做完，不抢着交付。
    github.state.pr.head.sha = 'head2'
    await executor.scan()
    expect(codex.jobs).toHaveLength(1)
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'ready', summary: '补好了，https://github.com/owner/app/pull/7' })
    await executor.scan()
    expect(codex.jobs).toHaveLength(2)
    expect(github.state.pr).toMatchObject({ draft: false, labels: [] })
  })

  it('换代码时旧执行方还在交付：新执行方不重复交付同一个 PR；同一个仓库的发布排在它后面，不在同一个检出目录里抢', async () => {
    const inFlight: InFlight = { runs: new Map(), held: new Map(), delivering: new Set(), lanes: new Map() }
    const { executor, options, codex, github, shells, outage, logs } = await setup(undefined, '', '', 'trust', { inFlight })
    const checks = () => shells.filter(command => command.startsWith('boxci')).length
    const reviews = () => codex.jobs.filter(job => job.review).length
    const deploys = () => shells.filter(command => command === './scripts/deploy.sh').length
    let release!: () => void
    outage.hold = new Promise(resolve => { release = resolve })
    const old = executor.scan()
    await vi.waitFor(() => expect(checks()).toBe(1), { timeout: 5_000 })

    // 旧执行方卡在检查上时，bruma ship 直接合入了一个小改动；这时发布换代码，新执行方起来查 GitHub。
    const ok = (context: string) => ({ context, state: 'success', description: context === 'bruma/lane' ? '直通：小改动：1 个文件 4 行，没碰关键路径' : '' })
    github.state.pushed.push({ sha: 'ship222', message: 'fix: 小改动', author: 'me', date: new Date(Date.now() - 3600_000).toISOString() })
    github.state.main.push('ship222')
    github.state.statuses.set('ship222', [ok('bruma/lane'), ok('bruma/check')])
    const reloaded = new Executor(options)
    const again = reloaded.scan()
    await vi.waitFor(() => expect(checks() > 1 || deploys() > 0 || inFlight.delivering.has('owner/app@ship222')).toBe(true), { timeout: 5_000 })
    expect(checks(), '同一个 PR 不再交付一遍').toBe(1)
    expect(deploys(), '直通提交的发布排在旧执行方后面').toBe(0)

    release()
    await Promise.all([old, again])
    const ended = (text: string) => logs.findIndex(line => line.includes(text))
    expect(ended('交付 owner/app#7 结束：live')).toBeGreaterThanOrEqual(0)
    expect(ended('直接合入的 owner/app@ship222 发布结束')).toBeGreaterThan(ended('交付 owner/app#7 结束：live'))
    expect([checks(), reviews()]).toEqual([1, 1])
  })

  it('每次换代码拿到的是同一份“正在做的事”；旧版留下的缺哪项补哪项', () => {
    const slot = Symbol.for('bruma.executor.inFlight')
    const older = new Set(['owner/app#7'])
    ;(globalThis as Record<symbol, unknown>)[slot] = { delivering: older }
    try {
      const shared = sharedInFlight()
      expect(shared.delivering).toBe(older)
      expect(shared.lanes).toBeInstanceOf(Map)
      expect(sharedInFlight()).toBe(shared)
    } finally { delete (globalThis as Record<symbol, unknown>)[slot] }
  })

  it('交付出错不找人拍板：告诉你一声（带上报错，日志里也有），下次查 GitHub 时自动重试', async () => {
    const { executor, call, github, codex, logs } = await setup()
    const gh = github.gh
    let broken = true
    github.gh = async args => { if (broken && args.join(' ').includes('Accept: application/vnd.github.diff')) throw new Error('gh: 连接超时'); return await gh(args) }
    await executor.scan()
    expect((await call('GET', '/outbox')).messages[0].text).toBe('【acme #7】**交付出错，稍后自动重试**（加个 /ping）\n\ngh: 连接超时\n\nhttps://github.com/owner/app/pull/7')
    expect(logs).toContainEqual('交付 owner/app#7 出错，下次查 GitHub 时重试：gh: 连接超时')
    broken = false
    await executor.scan()
    expect(codex.jobs).toHaveLength(1)
    expect(github.state.pr).toMatchObject({ merged: true })
  })

  it('交付接连出错：头一次说一声，之后说明不同也不再说；接连出错满一小时再说一声；走完一趟清零', async () => {
    const clock = { now: Date.now() }
    const { executor, call, github, codex } = await setup(undefined, '', '', 'trust', { now: () => clock.now })
    const gh = github.gh
    let broken = 1
    github.gh = async args => { if (broken && args.join(' ').includes('Accept: application/vnd.github.diff')) throw new Error(`gh: 连接超时（第 ${broken++} 次）`); return await gh(args) }
    const said = async (what: string) => ((await call('GET', '/outbox')).messages as any[]).filter(item => item.text.includes(what)).length
    await executor.scan()
    clock.now += 30 * 60_000
    await executor.scan()
    expect(await said('**交付出错，稍后自动重试**')).toBe(1)
    expect(await said('接连出错')).toBe(0)
    clock.now += 31 * 60_000
    await executor.scan()
    await executor.scan()
    expect(await said('**交付接连出错 61 分钟了，还在自动重试**')).toBe(1)
    const told = ((await call('GET', '/outbox')).messages as any[]).map(item => item.text)
    expect(told).toContainEqual('【acme #7】**交付出错，稍后自动重试**（加个 /ping）\n\ngh: 连接超时（第 1 次）\n\nhttps://github.com/owner/app/pull/7')
    expect(told).toContainEqual(expect.stringMatching(/^【acme #7】\*\*交付接连出错 61 分钟了，还在自动重试\*\*（加个 \/ping）\n\n最近一次：gh: 连接超时（第 [2-9] 次）\n\nhttps:\/\/github\.com\/owner\/app\/pull\/7$/))
    // 走完一趟（这里是审查打回）就清零：再出错算新的一回，头一次照样说，不接着上一回算时长。
    broken = 0
    codex.reviews.push('{"findings":[{"title":"app.js:3 少了错误处理","text":"上游挂了就 500"}]}')
    await executor.scan()
    expect(github.state.pr.draft).toBe(true)
    Object.assign(github.state.pr, { draft: false, labels: [], head: { ...github.state.pr.head, sha: 'head2' } })
    broken = 1
    clock.now += 5 * 60_000
    await executor.scan()
    expect(await said('**交付出错，稍后自动重试**')).toBe(2)
    expect(await said('接连出错')).toBe(1)
    broken = 0
    await executor.scan()
    expect(github.state.pr).toMatchObject({ merged: true })
  })

  it('合并后发布前出错（拉代码时网络断）：下一轮查 GitHub 时接着发布，不用等下一个 PR；上线了不再发布；没走交付合进来的不归这里发布', async () => {
    const { executor, call, github, shells, outage } = await setup()
    github.state.closed.push({ number: 9, title: '手动合的', html_url: 'https://github.com/owner/app/pull/9', merged_at: new Date().toISOString(), merge_commit_sha: 'm9', head: { sha: 'manual' } })
    const texts = async () => (await call('GET', '/outbox')).messages.map((item: any) => item.text) as string[]
    const deploys = () => shells.filter(command => command === './scripts/deploy.sh').length
    outage.fetch = 1
    await executor.scan()
    expect(github.state.pr).toMatchObject({ merged: true })
    expect(deploys()).toBe(0)
    expect(await texts()).toContainEqual(expect.stringContaining('**交付出错，稍后自动重试**（加个 /ping）'))
    await executor.scan()
    expect(deploys()).toBe(1)
    expect(await texts()).toContainEqual(expect.stringContaining('**已上线**（加个 /ping）'))
    await executor.scan()
    expect(deploys()).toBe(1)
  })

  it('好几个已合并的 PR 都没上线：只发最新合并的那个，更早的等它上线后核对线上版本就算上线，不再各发一遍', async () => {
    const { executor, call, github, shells, outage } = await setup()
    github.state.statuses.set('h6', [{ context: 'bruma/review', state: 'success', description: '' }])
    github.state.closed.push({ number: 6, title: '更早的', html_url: 'https://github.com/owner/app/pull/6', merged_at: new Date(Date.now() - 3600_000).toISOString(), merge_commit_sha: 'm6', head: { sha: 'h6' } })
    github.state.main.push('m6')
    outage.fetch = 1
    await executor.scan()
    expect(shells.filter(command => command === './scripts/deploy.sh')).toEqual([])
    await executor.scan()
    await executor.scan()
    expect(shells.filter(command => command === './scripts/deploy.sh')).toHaveLength(1)
    expect(github.state.statuses.get('m6')?.[0]).toMatchObject({ context: 'bruma/publish', state: 'success' })
    const texts = (await call('GET', '/outbox')).messages.map((item: any) => item.text)
    expect(texts).toContainEqual(expect.stringContaining('**已上线**（更早的）'))
  })

  it('合并后发布没成：10 分钟后自动再试；第一次和试满 3 次时告诉你（带上失败说明），中间那次不出声；试满就不再试', async () => {
    const clock = { now: Date.now() }
    const { executor, call, shells, outage, logs } = await setup(undefined, '', '', 'trust', { now: () => clock.now })
    // 失败说明和执行方日志里记的是同一份：发布命令的输出挑过一遍。
    const detail = () => {
      const line = logs.findLast(item => item.startsWith('交付 owner/app#7 结束：broken：'))!
      return line.slice('交付 owner/app#7 结束：broken：'.length)
    }
    const texts = async () => ((await call('GET', '/outbox')).messages.map((item: any) => item.text) as string[]).filter(text => text.includes('PR 已合并'))
    const deploys = () => shells.filter(command => command === './scripts/deploy.sh').length
    outage.publish = 3
    await executor.scan()
    clock.now = Date.now()
    expect(detail()).toContain('超过 45 分钟，已结束')
    expect(await texts()).toEqual([`【acme #7】**PR 已合并，但发布失败，10 分钟后自动再试**（加个 /ping）\n\n${detail()}\n\n第 1 次，最多试 3 次。https://github.com/owner/app/pull/7`])
    await executor.scan()
    expect(deploys()).toBe(1)
    clock.now += 11 * 60_000
    await executor.scan()
    expect(deploys()).toBe(2)
    expect(await texts()).toHaveLength(1)
    clock.now += 11 * 60_000
    await executor.scan()
    expect(deploys()).toBe(3)
    expect((await texts())[1]).toBe(`【acme #7】**PR 已合并，但发布试了 3 次都没成**（加个 /ping）\n\n${detail()}\n\n不再自动重试，你看一眼：https://github.com/owner/app/pull/7`)
    clock.now += 11 * 60_000
    await executor.scan()
    expect(deploys()).toBe(3)
  })

  it('合并后发布没成、再试一次成了：告诉你已上线；工单的单子先记“等着”，上线后结束', async () => {
    const clock = { now: Date.now() }
    const { executor, ask, call, github, outage } = await setup(undefined, '', '', 'trust', { now: () => clock.now })
    const ticket = await ask('给 acme 加个 /ping')
    await executor.take()
    github.state.pr.head.ref = `bruma/${ticket.id.slice(0, 8)}`
    outage.publish = 1
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'ready', summary: '加好了，https://github.com/owner/app/pull/7' })
    await executor.scan()
    const waiting = (await call('GET', `/tickets/${ticket.id}`)).ticket
    expect(waiting.ended).toBeUndefined()
    expect(waiting.assignments.at(-1).report).toMatchObject({ state: 'waiting', summary: expect.stringContaining('10 分钟后自动再试（第 1 次，最多 3 次）') })
    clock.now = Date.now() + 11 * 60_000
    await executor.scan()
    expect((await call('GET', `/tickets/${ticket.id}`)).ticket.ended).toMatchObject({ outcome: 'merged' })
  })

  it('工单的 PR 合并后发布试满 3 次都没成：停下问你，问题里带上失败说明', async () => {
    const clock = { now: Date.now() }
    const { executor, ask, call, github, outage, logs } = await setup(undefined, '', '', 'trust', { now: () => clock.now })
    const ticket = await ask('给 acme 加个 /ping')
    await executor.take()
    github.state.pr.head.ref = `bruma/${ticket.id.slice(0, 8)}`
    outage.publish = 3
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'ready', summary: '加好了，https://github.com/owner/app/pull/7' })
    for (let round = 0; round < 3; round++) {
      await executor.scan()
      clock.now = Date.now() + (round + 1) * 11 * 60_000
    }
    const line = logs.findLast(item => item.startsWith('交付 owner/app#7 结束：broken：'))!
    const detail = line.slice('交付 owner/app#7 结束：broken：'.length)
    expect(detail).toContain('超过 45 分钟，已结束')
    const stopped = (await call('GET', `/tickets/${ticket.id}`)).ticket
    expect(stopped.assignments.at(-1).report).toMatchObject({ state: 'blocked' })
    expect(stopped.attention.question).toBe(`PR https://github.com/owner/app/pull/7 已合并，但发布试了 3 次都没成：\n\n${detail}\n\n你看一眼；回一句话我转给原会话处理。`)
  })

  it('交付走完：合并、发布、线上版本对上后才结束工单，结果通知带上线上版本', async () => {
    const { executor, ask, call, github, shells, hub } = await setup()
    github.state.files.set('.bruma/delivery.yml', 'check: test\npublish: ./scripts/deploy.sh\nhealth: ssh hub-host curl -fsS http://127.0.0.1:4600/health\n')
    const ticket = await ask('给 acme 加个 /ping')
    await executor.take()
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'ready', summary: '加好了，https://github.com/owner/app/pull/7' })
    expect((await call('GET', `/tickets/${ticket.id}`)).ticket.ended).toBeUndefined()
    await executor.ship(ticket.id)

    expect(shells).toEqual(['boxci run test', 'ssh hub-host curl -fsS http://127.0.0.1:4600/health', './scripts/deploy.sh', 'ssh hub-host curl -fsS http://127.0.0.1:4600/health'])
    const ended = (await call('GET', `/tickets/${ticket.id}`)).ticket
    expect(ended.ended).toMatchObject({ by: 'executor', outcome: 'merged' })
    expect(ended.assignments.at(-1).report.summary).toBe('已合并并上线，线上版本 merge-o：https://github.com/owner/app/pull/7')
    const { messages } = await call('GET', '/outbox')
    expect(messages.map((item: any) => item.text)).toContainEqual(expect.stringMatching(/^【acme #7】\*\*已完成，PR 已合并\*\*[\s\S]*线上版本 merge-o/))
    // 工单的 PR 进度报进工单，不开飞书主卡。
    expect(hub.prCards.get('owner/app#7')).toBeUndefined()
  })

  it('你回答了待决定，执行方把回答发进原会话；会话没了就在原目录开新会话并记下', async () => {
    const { call, alma, executor, ask } = await setup()
    const ticket = await ask('给 acme 加个按分组限速的开关')
    await executor.take()
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'blocked', summary: '默认值没定', question: '默认开还是关', options: ['默认开', '默认关'] })
    const { ticket: asked } = await call('GET', `/tickets/${ticket.id}`)
    await call('POST', '/answers', { attention: asked.attention.id, option: '默认关' })

    await executor.deliver(ticket.id)
    expect(alma.tasks[1]).toMatchObject({ pane: 'w1:p1' })
    expect(alma.tasks[1].text).toContain('默认关')

    // 再问一次，这回会话被关掉了。
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'blocked', summary: '名字没定', question: '开关叫什么', options: ['限速', '节流'] })
    const { ticket: again } = await call('GET', `/tickets/${ticket.id}`)
    await call('POST', '/answers', { attention: again.attention.id, option: '节流' })
    alma.chats.clear()
    await executor.deliver(ticket.id)
    expect(alma.tasks[2]).toMatchObject({ agent: 'claude', cwd: again.execution.directory })
    expect(alma.tasks[2].text).toContain('原来的会话已经不在了')
    expect(alma.tasks[2].text).toContain('节流')
    expect((await call('GET', `/tickets/${ticket.id}`)).ticket.execution.session).toBe('w1:p2')
  })

  it('会话被 Alma 休眠了：回答发进去之前先叫醒原会话，不另开；叫不醒就当它不在了，在原目录新开，回答不丢', async () => {
    const { call, alma, executor, ask, logs } = await setup('{ project: acme, mode: herdr }', '', '', 'ready')
    const ticket = await ask('给 acme 加个按分组限速的开关')
    await executor.take()
    const answer = async (option: string, options: string[]) => {
      await call('POST', `/tickets/${ticket.id}/report`, { state: 'blocked', summary: '没定', question: '选哪个', options })
      const { ticket: asked } = await call('GET', `/tickets/${ticket.id}`)
      await call('POST', '/answers', { attention: asked.attention.id, option })
      await executor.deliver(ticket.id)
    }
    alma.nap('w1:p1', 'abc-123')
    await answer('默认关', ['默认开', '默认关'])
    expect(alma.woken).toEqual(['w1:p1'])
    expect(alma.tasks[1]).toMatchObject({ pane: 'w1:p1' })
    expect(alma.tasks[1].text).toContain('默认关')
    expect(alma.opened).toHaveLength(1)
    expect(logs).toContain('叫醒了 Alma 休眠的会话 w1:p1')

    // 又睡着了，这回叫不醒：回答是从中台取走了才发的，当场在原目录新开一个交给它。
    alma.nap('w1:p1', 'abc-123')
    alma.state.unwakeable.add('w1:p1')
    await answer('节流', ['限速', '节流'])
    expect(logs.some(line => line.includes('没能叫醒 Alma 休眠的会话 w1:p1'))).toBe(true)
    expect(alma.tasks[2]).toMatchObject({ pane: 'w1:p2' })
    expect(alma.tasks[2].text).toContain('原来的会话已经不在了')
    expect(alma.tasks[2].text).toContain('节流')
    expect(alma.woken).toEqual(['w1:p1'])
  })

  it('你叫停的单告诉会话停下；会话自己报了做完的，收到停止广播也不去打扰', async () => {
    const { call, alma, executor, ask } = await setup()
    const stopped = await ask('给 acme 加个开关')
    await executor.take()
    const finished = await ask('给 acme 改个文案')
    await executor.take()
    await call('POST', `/tickets/${stopped.id}/stop`, { reason: '不做了' })
    await executor.halt(stopped.id, '不做了')
    await call('POST', `/tickets/${finished.id}/report`, { state: 'ready', summary: '改好了' })
    const { ticket } = await call('GET', `/tickets/${finished.id}`)
    await executor.halt(finished.id, 'done', ticket.assignments.at(-1).id)
    expect(alma.tasks.slice(2)).toEqual([expect.objectContaining({ pane: 'w1:p1', text: expect.stringContaining('已停止：不做了') })])
  })

  it('叫停的单，会话被 Alma 休眠了就不叫醒：它本来就没在干活', async () => {
    const { call, alma, executor, ask } = await setup('{ project: acme, mode: herdr }', '', '', 'ready')
    const stopped = await ask('给 acme 加个开关')
    await executor.take()
    alma.nap('w1:p1', 'abc-123')
    await call('POST', `/tickets/${stopped.id}/stop`, { reason: '不做了' })
    await executor.halt(stopped.id, '不做了')
    expect(alma.woken).toEqual([])
    expect(alma.tasks).toHaveLength(1)
  })

  it('会话停了却没回报：连着两次看到才替它报一条要你看的；回报过的、在干活的不管', async () => {
    const { call, alma, executor, ask } = await setup()
    const quiet = await ask('给 acme 加个开关')
    await executor.take()
    const busy = await ask('给 acme 补个测试')
    await executor.take()
    const done = await ask('给 acme 改个文案')
    await executor.take()

    await executor.check()                       // 都在干活
    alma.chats.get('w1:p1')!.status = 'idle'     // 停了，没回报
    alma.chats.get('w1:p3')!.status = 'done'     // 停了，但回报过
    await call('POST', `/tickets/${done.id}/report`, { state: 'progress', summary: '改好了，在等检查' })
    await executor.check()
    expect((await call('GET', `/tickets/${quiet.id}`)).ticket.attention).toBeUndefined()
    await executor.check()

    const flagged = (await call('GET', `/tickets/${quiet.id}`)).ticket
    expect(flagged.attention.question).toContain('w1:p1')
    expect(flagged.assignments.at(-1).report).toMatchObject({ state: 'blocked' })
    expect((await call('GET', `/tickets/${busy.id}`)).ticket.attention).toBeUndefined()
    expect((await call('GET', `/tickets/${done.id}`)).ticket.attention).toBeUndefined()
    await executor.check()                       // 等你回答期间不再重复报
    expect((await call('GET', `/tickets/${quiet.id}`)).ticket.assignments.at(-1).report.summary).toContain('没有回报')
  })

  it('挂着广播：有活自动领，中台断开后自己重连', async () => {
    const { alma, executor, ask } = await setup()
    const stop = executor.start(); stops.push(stop)
    await new Promise(resolve => setTimeout(resolve, 50))
    await ask('给 acme 加个开关')
    for (let i = 0; i < 50 && !alma.tasks.length; i++) await new Promise(resolve => setTimeout(resolve, 20))
    expect(alma.tasks).toHaveLength(1)
  })

  it('通知不归执行方发：中台喊有通知也不去取，通知留在发件箱里', async () => {
    const { call, executor } = await setup()
    stops.push(executor.start())
    await new Promise(resolve => setTimeout(resolve, 50))
    await call('POST', '/notices', { key: 'owner/app#1|live', text: '**已上线**（一）' })
    await new Promise(resolve => setTimeout(resolve, 100))
    expect((await call('GET', '/outbox')).messages).toHaveLength(1)
  })
  it('Alma 换了版本、接口认不得：连着两次都认不得才递需求给中台开单修、通知你；同一个版本只报一次', async () => {
    const { executor, call, logs, handoff } = await setup()
    // 假的 Alma 只有会话列表和休眠，定时任务、线程都回 404，就是认不得；还没用过统筹（没有登记文件）不算。
    await executor.watchAlma()
    expect((await call('GET', '/tickets')).tickets).toEqual([])
    await executor.watchAlma()
    const [ticket] = (await call('GET', '/tickets')).tickets
    expect(ticket.title).toBe('Alma 0.4.1399 的接口跟上')
    const notices = (await call('GET', '/outbox')).messages.filter((message: any) => message.text.includes('接口认不得了'))
    expect(notices.map((message: any) => message.text)).toEqual([
      `【bruma】**Alma 0.4.1399 有 2 个接口认不得了**（通知用的定时任务和主对话、线程所在的项目目录）\n\n已交给中台开单修（工单 ${ticket.id.slice(0, 8)}）。`])
    expect(JSON.parse(readFileSync(join(handoff, 'alma.json'), 'utf8'))).toMatchObject({ version: '0.4.1399', failures: [{ name: '通知用的定时任务和主对话' }, { name: '线程所在的项目目录' }] })
    // 记下查过了：同一个版本不再查、不再递。
    await executor.watchAlma()
    expect((await call('GET', '/tickets')).tickets).toHaveLength(1)
    expect(logs.filter(line => line.includes('认不得'))).toHaveLength(1)
  })

  it('Alma 换过版本、满 7 天：递一张审计需求给中台开单，不另外通知；同一段只递一次；头一回只记起点', async () => {
    const now = Date.parse('2026-12-09T00:00:00Z')
    const { executor, call, logs, handoff } = await setup(undefined, '', '', 'trust', { now: () => now })
    await executor.auditAlma()
    expect((await call('GET', '/tickets')).tickets).toEqual([])
    expect(JSON.parse(readFileSync(join(handoff, 'alma.json'), 'utf8')).audit).toEqual({ version: '0.4.1399', at: '2026-12-09T00:00:00.000Z' })

    writeFileSync(join(handoff, 'alma.json'), JSON.stringify({ audit: { version: '0.4.1300', at: '2026-12-01T00:00:00.000Z' } }))
    await executor.auditAlma()
    await executor.auditAlma()
    const tickets = (await call('GET', '/tickets')).tickets
    expect(tickets.map((ticket: any) => ticket.title)).toEqual(['Alma 升级审计：0.4.1300 → 0.4.1399'])
    expect(JSON.parse(readFileSync(join(handoff, 'alma.json'), 'utf8')).audit).toEqual({ version: '0.4.1399', at: '2026-12-09T00:00:00.000Z' })
    expect(logs).toContain(`Alma 从 0.4.1300 升到 0.4.1399，满 7 天了：开了审计工单 ${tickets[0].id.slice(0, 8)}`)
    expect((await call('GET', '/outbox')).messages.filter((message: any) => message.text.includes('审计'))).toEqual([])
  })

  it('审计需求中台没开成单（研判出错、拿不准）：说一声，照样记下这一段审过', async () => {
    const now = Date.parse('2026-12-09T00:00:00Z')
    const { options, call, handoff } = await setup(undefined, '', '', 'trust', { now: () => now })
    writeFileSync(join(handoff, 'alma.json'), JSON.stringify({ audit: { version: '0.4.1300', at: '2026-12-01T00:00:00.000Z' } }))
    // 中台的研判器出错时，`/requests` 回来没有工单。
    const send = (async (url: string | URL | Request, init?: RequestInit) => String(url).endsWith('/requests') ? Response.json({ ticket: null, decision: { kind: 'unavailable' } })
      : options.send!(url, init)) as typeof fetch
    await new Executor({ ...options, send }).auditAlma()
    expect((await call('GET', '/outbox')).messages.map((message: any) => message.text)).toEqual([
      '【bruma】**Alma 升级审计没开成单**（0.4.1300 → 0.4.1399）\n\n中台这次没接；要审的话跟 Alma 说一声“审一下 Alma 的升级”。'])
    expect(JSON.parse(readFileSync(join(handoff, 'alma.json'), 'utf8')).audit.version).toBe('0.4.1399')
  })

  it('新会话停在信任确认上：先替你选“信任”，等 agent 就绪再发任务；没有这一问就直接发', async () => {
    const asked = await setup()
    await asked.ask('给 acme 加个开关')
    await asked.executor.take()
    expect(asked.alma.keys).toEqual([{ pane: 'w1:p1', keys: ['down', 'enter'] }])
    expect(asked.alma.tasks).toHaveLength(1)
    expect(asked.alma.chats.get('w1:p1')).toMatchObject({ agent: 'claude', status: 'working' })
    await running?.close(); running = undefined

    const plain = await setup('{ project: acme, mode: herdr }', '', '', 'ready')
    await plain.ask('给 acme 加个开关')
    await plain.executor.take()
    expect(plain.alma.keys).toEqual([])
    expect(plain.alma.tasks).toHaveLength(1)
  })

  it('信任确认晚一拍才出来（herdr 先报了空闲）：不抢着发任务，等确认完再发', async () => {
    const { alma, executor, ask } = await setup('{ project: acme, mode: herdr }', '', '', 'late')
    await ask('给 acme 加个开关')
    await executor.take()
    expect(alma.keys).toEqual([{ pane: 'w1:p1', keys: ['down', 'enter'] }])
    expect(alma.tasks).toHaveLength(1)
  })

  it('新版 Codex 的信任确认（过这一问之前 hc 认不出 agent）：光标已在“Trust and continue”上，只按回车', async () => {
    const { alma, executor, ask } = await setup('{ project: acme, mode: herdr }', '', 'codex', 'codex')
    await ask('给 acme 加个开关')
    await executor.take()
    expect(alma.keys).toEqual([{ pane: 'w1:p1', keys: ['enter'] }])
    expect(alma.tasks).toHaveLength(1)
    expect(alma.chats.get('w1:p1')).toMatchObject({ agent: 'codex', status: 'working' })
  })

  it('会话一直没就绪：关掉重开，一共开 3 次；还不行就不发任务、不记开工，记下出错并告诉你', async () => {
    const { alma, executor, ask, call, logs } = await setup('{ project: acme, mode: herdr }', '', '', 'stuck')
    const ticket = await ask('给 acme 加个开关')
    await executor.handle({ type: 'job' })
    expect(alma.opened).toHaveLength(3)
    expect(alma.closed).toEqual(['w1:p1', 'w1:p2', 'w1:p3'])
    expect(alma.tasks).toEqual([])
    expect((await call('GET', `/tickets/${ticket.id}`)).ticket.execution).toBeUndefined()
    expect(logs.at(-1)).toContain('一直没准备好')
    expect(((await call('GET', '/outbox')).messages as any[]).map(item => item.text)).toContainEqual(expect.stringContaining('开了 3 次会话都没起来'))
  })

  it('开完会话向 Alma 核对一次：看得到不出声；看不到就记下并通知你；Alma 没开只记一笔。三种情况活都照常开工', async () => {
    const outbox = async (call: (method: string, path: string) => Promise<any>) => ((await call('GET', '/outbox')).messages as any[]).filter(item => item.text.includes('在 Alma 里看不到'))
    const seen = await setup('{ project: acme, mode: herdr }', '', '', 'ready')
    await seen.ask('给 acme 加个开关')
    await seen.executor.take()
    expect(await outbox(seen.call)).toEqual([])
    expect(seen.logs.filter(line => line.includes('Alma'))).toEqual([])
    await shut()

    const hidden = await setup('{ project: acme, mode: herdr }', '', '', 'ready')
    hidden.alma.state.hidden = true
    const ticket = await hidden.ask('给 acme 加个开关')
    await hidden.executor.take()
    expect((await hidden.call('GET', `/tickets/${ticket.id}`)).ticket.execution).toMatchObject({ session: 'w1:p1' })
    expect(hidden.alma.tasks).toHaveLength(1)
    const [notice] = await outbox(hidden.call)
    expect(notice.text).toContain(`工单 ${ticket.id.slice(0, 8)}`)
    expect(notice.text).toMatch(/^【acme】\*\*中台开的 herdr 会话在 Alma 里看不到\*\*/)
    expect(notice.text).toContain('w1:p1')
    expect(hidden.logs.some(line => line.includes('Alma 里看不到会话 w1:p1'))).toBe(true)
    await shut()

    const down = await setup('{ project: acme, mode: herdr }', '', '', 'ready')
    down.alma.state.down = true
    const other = await down.ask('给 acme 加个开关')
    await down.executor.take()
    expect((await down.call('GET', `/tickets/${other.id}`)).ticket.execution).toMatchObject({ session: 'w1:p1' })
    expect(await outbox(down.call)).toEqual([])
    expect(down.logs.some(line => line.includes('没能向 Alma 核对会话 w1:p1'))).toBe(true)
  })

  it('工单结束后收掉它名下的会话：只收带这张工单标签的，没结束的工单、你自己开的会话不动；收过的不再重复收', async () => {
    const { alma, executor, ask, call, logs } = await setup('{ project: null, mode: herdr }', '', '', 'ready')
    const first = await ask('查一下上周的账单')
    await executor.take()
    const second = await ask('再查一下这周的')
    await executor.take()
    alma.chats.set('mine', { pane_id: 'mine', agent: 'claude', status: 'idle', cwd: '/elsewhere', folder: '/elsewhere', ticket: '', screen: '' })
    await executor.tidy()
    expect(alma.closed).toEqual([])
    await call('POST', `/tickets/${first.id}/report`, { state: 'ready', summary: '查好了' })
    expect((await call('GET', `/tickets/${first.id}`)).ticket.ended).toBeTruthy()
    await executor.tidy()
    expect(alma.closed).toEqual(['w1:p1'])
    expect([...alma.chats.keys()]).toEqual(['w1:p2', 'mine'])
    expect(logs.at(-1)).toContain(`工单 ${first.id.slice(0, 8)} 已结束，收掉会话 w1:p1`)
    // 同一个编号后来又冒出一个会话（不该发生，但发生了也不去动它）：收过的工单不再查。
    alma.chats.set('w1:p9', { pane_id: 'w1:p9', agent: 'claude', status: 'idle', cwd: '/x', folder: '/x', ticket: first.id.slice(0, 8), screen: '' })
    await executor.tidy()
    expect(alma.closed).toEqual(['w1:p1'])
    expect((await call('GET', `/tickets/${second.id}`)).ticket.ended).toBeFalsy()
  })

  it('工单结束后，每小时那遍清理把它的分支一起清：没结束的不清，没清成的下一遍接着清（无头的也一样）', async () => {
    const clock = { now: Date.now() }
    const { executor, ask, codex, checkouts, refs, logs } = await setup('{ project: acme, mode: headless }', '', '', 'ready', { now: () => clock.now })
    checkouts.list = 'worktree /repos/acme\nHEAD aaa\nbranch refs/heads/main\n'
    const ticket = await ask('给 acme 加个开关')
    await executor.take()
    const branch = `bruma/${ticket.id.slice(0, 8)}`
    refs.list = `main\n${branch}\n`
    const cleaned = () => logs.filter(line => line.includes(`删掉本机分支 ${branch}`)).length
    await executor.scan()
    expect(cleaned(), '工单还开着，不清').toBe(0)
    await codex.finish({ code: 0, last: '做完了' })
    await executor.scan()
    expect(cleaned(), '不到一小时，不清').toBe(0)
    clock.now += 61 * 60_000
    await executor.scan()
    expect(cleaned()).toBe(1)
    // 假的 git 还列着这条分支，就当上一遍没清成：下一遍接着清，没有记成清过。
    clock.now += 61 * 60_000
    await executor.scan()
    expect(cleaned()).toBe(2)
  })

  it('刚结束的工单先留一阵子：你可能还想看一眼它的屏幕', async () => {
    const { alma, executor, ask, call } = await setup('{ project: null, mode: herdr }', '', '', 'ready', { lingerMs: 3600_000 })
    const ticket = await ask('查一下上周的账单')
    await executor.take()
    await call('POST', `/tickets/${ticket.id}/report`, { state: 'ready', summary: '查好了' })
    await executor.tidy()
    expect(alma.closed).toEqual([])
  })

  it('远程接着做：在原目录用原会话编号续上，归到项目的工作区；已经续过还开着的直接用它，不再开一个', async () => {
    const alma = fakeAlma('ready')
    const session = { agent: 'claude', session: 'abc-123', host: 'mac', cwd: '/work/abcd1234', root: '/repos/acme' }
    const options = { host: 'mac', exists: () => true }
    expect(await resume(alma.herdr, session, options)).toEqual({ pane: 'w1:p1', reused: false })
    expect(alma.opened).toEqual([{ cwd: '/work/abcd1234', agent: 'claude', folder: '/repos/acme', labels: { [SESSION_LABEL]: 'claude:abc-123' }, args: ['--resume', 'abc-123'] }])
    expect(alma.tasks).toEqual([])                       // 续上就行，不往里发话
    expect(await resume(alma.herdr, session, options)).toEqual({ pane: 'w1:p1', reused: true })
    expect(alma.opened).toHaveLength(1)
    // 那个会话里的 agent 退出了：再续就新开一个。
    alma.chats.get('w1:p1')!.agent = null
    expect(await resume(alma.herdr, session, options)).toEqual({ pane: 'w1:p2', reused: false })
    // Codex 的写法不一样；没记主目录的老会话就归到它自己的目录。
    await resume(alma.herdr, { agent: 'codex', session: 'th-9', host: 'mac', cwd: '/repos/other' }, options)
    expect(alma.opened.at(-1)).toMatchObject({ agent: 'codex', folder: '/repos/other', args: ['resume', 'th-9'] })
  })

  it('远程接着做：握着这个会话的原窗口被 Alma 休眠了，就叫醒它接着用，不另开一个续同一个会话；叫不醒就另开', async () => {
    const alma = fakeAlma('ready')
    const herdr = waking(alma.herdr, almaSleep('http://alma', alma.send), { pause: async () => {} })
    const session = { agent: 'claude', session: 'abc-123', host: 'mac', cwd: '/repos/acme' }
    const options = { host: 'mac', exists: () => true }
    // 你在 Alma 里开的窗口（不带续接标签），闲着被 Alma 睡掉了。
    await alma.herdr.open({ cwd: '/repos/acme', agent: 'claude', folder: '/repos/acme' })
    alma.nap('w1:p1', 'abc-123')
    expect(await resume(herdr, session, options)).toEqual({ pane: 'w1:p1', reused: true })
    expect(alma.woken).toEqual(['w1:p1'])
    expect(alma.opened).toHaveLength(1)
    // 睡着的是别的会话：不认错。
    alma.nap('w1:p1', 'other-9')
    expect(await resume(herdr, session, options)).toEqual({ pane: 'w1:p2', reused: false })
    // 续出来的窗口也睡着了，这回叫不醒：按不在了办，另开。
    alma.nap('w1:p2', 'abc-123')
    alma.state.unwakeable.add('w1:p2')
    expect(await resume(herdr, session, options)).toEqual({ pane: 'w1:p3', reused: false })
    expect(alma.woken).toEqual(['w1:p1'])
  })

  it('续不了的说清楚：会话在别的机器上、原目录没了、不认识的 agent；这几种都不开会话', async () => {
    const alma = fakeAlma('ready')
    const session = { agent: 'claude', session: 'abc-123', host: 'mac', cwd: '/gone' }
    await expect(resume(alma.herdr, session, { host: 'studio', exists: () => true })).rejects.toThrow('这个会话在 mac 上，这台机器是 studio')
    await expect(resume(alma.herdr, session, { host: 'mac', exists: () => false })).rejects.toThrow('原来的目录已经不在了：/gone')
    await expect(resume(alma.herdr, { ...session, agent: 'pi' }, { host: 'mac', exists: () => true })).rejects.toThrow(ResumeError)
    expect(alma.opened).toEqual([])
    expect(() => resumeArgs({ agent: 'pi', session: 'x' })).toThrow('不知道怎么续接 pi')
  })

  it('挑要续的会话：没点分支就是最近有动静的那条线，点了就是那条；取线上最近的会话；对不上时列出有哪些', () => {
    const one = (session: string) => ({ agent: 'claude', session, host: 'mac', cwd: '/p' })
    const lines = [{ branch: 'feat/new', sessions: [one('s3'), one('s2')] }, { branch: 'main', sessions: [one('s1')] }, { branch: '', sessions: [one('s0')] }]
    expect(pick(lines)).toMatchObject({ branch: 'feat/new', session: { session: 's3' } })
    expect(pick(lines, 'main')).toMatchObject({ branch: 'main', session: { session: 's1' } })
    expect(() => pick(lines, 'feat/gone')).toThrow('没有分支 feat/gone 上的开发线。有的是：feat/new、main、（不在分支上）')
    expect(() => pick([])).toThrow('最近没有开发会话的记录')
  })

  it('交代给 agent 的话：中台在默认地址时不带 BRUMA_URL', () => {
    const text = brief({ ticketId: 'abcdef0123456789', title: '标题', scope: '要做的事', agent: 'claude', directory: '/w' })
    expect(text).toContain('bruma report abcdef01 progress')
    expect(text).not.toContain('BRUMA_URL')
    expect(text).toContain('不要用 bruma request')
  })

  it('跑命令：内存里只留最后一段输出，给了 logFile 就把完整输出写进去，开头的报错在文件里找得到', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bruma-shell-'))
    const logFile = join(dir, 'out.log')
    const result = await runShell(`printf 'fatal: early\\n'; head -c ${OUTPUT_CHARS + 50_000} /dev/zero | tr '\\0' x; exit 3`, { cwd: dir, timeoutMs: 30_000, logFile })
    expect(result.code).toBe(3)
    expect(result.output.length).toBe(OUTPUT_CHARS)
    expect(result.output).not.toContain('fatal')
    const full = readFileSync(logFile, 'utf8')
    expect(full.startsWith('fatal: early\n')).toBe(true)
    expect(full.length).toBe('fatal: early\n'.length + OUTPUT_CHARS + 50_000)
  })
})
