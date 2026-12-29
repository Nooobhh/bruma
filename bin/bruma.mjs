#!/usr/bin/env node
// bruma：中台和 Mac 执行方的命令行。
import { parseArgs } from 'node:util'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve as absolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ConfigError, DEFAULT_PORT, fixedJudge, loadHubConfig } from '../server/hub/config.ts'

const USAGE = `用法:
  bruma serve                                  启动常驻进程（一直开着）
  bruma judge <文字>                           直接问一次 Jev 和大模型，看它们怎么判；不经过常驻进程

  Alma 这一头:
  bruma request <文字> [--id <消息编号>] [--title <标题>]
                                               交给中台研判、派给执行方去做
  bruma track <文字> [--project <项目>] [--title <标题>] [--id <消息编号>]
                                               Alma 自己接手直接做的事，登记一声；之后用 report 同步进度
  bruma answer <待决定编号> <选项> [--id <消息编号>]
  bruma outbox                                 看还没发出去的通知
  bruma sent <通知编号>                        记下某条通知已经发了

  执行方这一头:
  bruma listen [--worker <名字>] [--host <机器>]   挂着听广播
  bruma claim  [--worker <名字>] [--host <机器>]   领一条活
  bruma started <工单> [--host <机器>] [--session <会话>] [--branch <分支>] [--directory <目录>] [--agent <agent>]
  bruma inputs <工单>                          收下等着的输入
  bruma report <工单> <状态> <摘要> [--question <问题> --option <选项> --option <选项> [--default <选项>]]
                                               状态: progress waiting ready blocked failed dropped
                                               --default：能回滚的决定给个默认选项，3 小时没人答就按它继续；高风险的不给
                                               ready 的摘要里附了项目仓库的 PR 链接：工单等这个 PR 交付上线才结束

  Mac 上的执行方（由菜单栏应用 Bruma.app 跑）:
  bruma app install [--mode standalone|hub] [--worker <名字>] [--host <机器>] [--work-root <目录>] [--projects-root <目录>] [--tunnel <ssh 主机>]
                                               Bruma.app 守护执行方：从这份仓库（平时是发布目录）构建、装进 ~/Applications、登录自启；
                                               首次默认本机独立（按项目运行 CI/CD），--mode hub 连中台，--tunnel 经 SSH；升级沿用原模式。
                                               已经在跑的（发布时）只在 mac/app 变了才重建，执行方在进程里换代码；
                                               在跑时不改设置，要换先 app remove（手上的活会断）
  bruma app remove                             停掉 Bruma.app、不再自启
  bruma health                                 独立模式看本机进程、版本、心跳和扫描状态；中台模式核对双方版本

  本机独立模式：
  bruma project register [目录] [--description <说明>] [--integration full|ci|cd|none] [--draft] [--confirm-external-owner] [--check <阶段名或命令>] [--publish <命令>]
                                                登记项目并选择 CI/CD 能力
  bruma project unregister [目录]               注销，保留配置
  bruma project migrate [目录] [--description <说明>] [--untrack] [--confirm-external-owner]  备份并迁移旧配置，取消跟踪需显式确认
  bruma project confirm [目录] [--confirm-external-owner]  用户核对配置后确认启用；register --draft 只创建待补全骨架
  bruma project list                           本机发现、登记状态和配置问题
  bruma worker cicd on|off|status              本机 CI/CD 总开关和任务状态
  bruma ship <owner/repo#PR> [--wait]          将已有 PR 交给本机 Worker；--wait 等待执行完成
  bruma pending                                查看需本机人工裁决的任务及裁决编号
  bruma approve <裁决编号|owner/repo#PR> [--reject]  批准或拒绝本机待裁决项
  bruma dispute <owner/repo#PR> --head <提交> --eval-ref <引用> --test-id <测试 ID> --kind <类型> --scenario <场景> --expect <预期> --failure <失败输出> --evidence-file <证据文件>
                                                对评估失败的测试提出争议并立即交本机 Worker 暂停等待裁决

  中台模式项目:
  bruma ship [--body-file <PR 说明>] [--title <PR 标题>] [--full] [--dry] [--message <合入说明>] [--big <为什么拆不开>]
  bruma dispute <owner/repo#PR> --head <提交> --eval-ref <引用> --test-id <测试 ID> --kind <类型> --scenario <场景> --expect <预期> --failure <失败输出> --evidence-file <证据文件>
                                               对评估失败的指定测试提出争议并附证据，提交后由 haze 在 PR 卡片上裁定
                                               改动都提交好之后跑（用户说“提交”时）：按项目规则算这次走哪条路。只改文档、或没碰关键路径的小改动，
                                               检查通过后直接合入默认分支，不开 PR；其余的当场开 PR 交给交付（说明用 --body-file 给）。--dry 只算不做，--full 点名走完整流程
                                               退出码 3：要走完整流程但没给 PR 说明（分支已推上去，写好说明带 --body-file 再跑一次）
                                               退出码 5：代码改动超过 800 行（不算测试和文档），什么都没推；先拆开，拆不开带 --big "<理由>" 再跑
  bruma init [--description <一句话说明>]   在项目根下的项目里跑：没有 git 就建，没有 origin 就在 GitHub 上建私有仓库，
                                               写好 .bruma/project.yml（合入旧的 .bruma/delivery.yml）；全新的项目再铺好文档，
                                               配置、两份 README、.gitignore 作为 main 上的第一个提交推上去（CLAUDE.md、ROADMAP 只留本机）；
                                               别的情况提交和开 PR 留给你

  agent 上的 hook（执行点拦截 + 开发进度同步）:
  bruma hooks install                          挂上。拦截：Claude Code、Codex、Alma 跑 shell 命令前先过一道，整仓编译和全量测试放 InstaBox，
                                               接入交付的仓库不自己合并、不直推 main。独立模式不挂 Alma、不自动唤醒或上传进度。
                                               有 ~/.config/bruma/private-words.txt 时，GitHub 上公开的仓库推送前查私有词
  bruma hooks remove                           摘下；拦过什么记在 ~/.local/share/bruma/guard.log，同步出的错记在 sync.log

  开发线（你在各项目里的开发会话做到哪了）:
  bruma lines [--all]                          最近两周有动静的开发线；--all 看全部
  bruma line <项目> [--all]                    一个项目的各条开发线、最近几轮、当前主线和记忆
  bruma resume <项目> [--branch <分支>] [--host <机器>]
                                               在 herdr 里续上这个项目最近的开发会话（点了分支就续那条线上的），手机上就能接着做
  bruma digest [--peek]                        上次拉取之后的开发进度变化（给 Alma 定时拉）；--peek 只看，不记拉到哪了

  查看与处理:
  bruma tickets [--all]                        没结束的工单；--all 连结束的一起
  bruma alerts                                 告警（hub.yml 里 alerts 列的来源）：开的单、还没恢复的、各告警项收到几条（只有 ALERTS_TICKETS 里的告警项真开单，其余只记账）
  bruma ticket <工单>                          一张工单的全部记录
  bruma retry <工单> | stop <工单> [--reason <原因>]

通用: --config <文件>（默认 ~/.config/bruma/hub.yml）  --json 原样输出
工单和待决定的编号可以只写开头 8 位。常驻进程的地址默认是本机，可用环境变量 BRUMA_URL 改。
退出码: 0 成功，1 中台拒绝了这次请求，2 用法或配置有误，75 连不上常驻进程。`

class UsageError extends Error {}

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
/** 发布脚本把提交号写进发布目录的 VERSION；开发目录里没有。/health 每次现读：中台用到的代码没变时发布只换这个文件、不重启（scripts/deploy.sh）。 */
const readVersion = () => { try { return readFileSync(join(REPO, 'VERSION'), 'utf8').trim() || undefined } catch { return undefined } }

const { values: flags, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        config: { type: 'string' }, json: { type: 'boolean' }, all: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
        id: { type: 'string' }, title: { type: 'string' }, conversation: { type: 'string' },
        mode: { type: 'string' }, worker: { type: 'string' }, host: { type: 'string' }, session: { type: 'string' }, branch: { type: 'string' }, directory: { type: 'string' },
        question: { type: 'string' }, option: { type: 'string', multiple: true }, default: { type: 'string' }, reason: { type: 'string' }, agent: { type: 'string' }, 'work-root': { type: 'string' }, 'projects-root': { type: 'string' }, tunnel: { type: 'string' },
        project: { type: 'string' }, peek: { type: 'boolean' }, description: { type: 'string' }, untrack: { type: 'boolean' }, 'confirm-external-owner': { type: 'boolean' }, draft: { type: 'boolean' },
        integration: { type: 'string' }, check: { type: 'string' }, publish: { type: 'string' },
        full: { type: 'boolean' }, dry: { type: 'boolean' }, wait: { type: 'boolean' }, message: { type: 'string' }, 'body-file': { type: 'string' }, title: { type: 'string' }, big: { type: 'string' },
        head: { type: 'string' }, 'eval-ref': { type: 'string' }, 'test-id': { type: 'string' }, kind: { type: 'string' }, scenario: { type: 'string' }, expect: { type: 'string' }, failure: { type: 'string' }, 'evidence-file': { type: 'string' }, evidence: { type: 'string' }, reject: { type: 'boolean' },
      },
    })
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`)
    process.exit(2)
  }
})()
const [command, ...rest] = positionals

function need(count, what) {
  if (rest.length < count) throw new UsageError(`${command} 还需要：${what}`)
  return rest
}
const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined))
const worker = () => defined({ worker: flags.worker, host: flags.host })

function baseUrl() {
  if (process.env.BRUMA_URL) return process.env.BRUMA_URL.replace(/\/+$/, '')
  let port = DEFAULT_PORT
  try { port = loadHubConfig(flags.config).port } catch { /* 没有配置文件时用默认端口 */ }
  return `http://127.0.0.1:${port}`
}
async function call(method, path, body) {
  let response
  try {
    response = await fetch(baseUrl() + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  } catch {
    console.error(`连不上中台（${baseUrl()}）。中台在本机就先运行 bruma serve；在别的机器上就看 Bruma.app（菜单栏的雁群图标）起的通道通不通。`)
    process.exit(75)
  }
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    console.error(data.error?.message ?? `中台返回 HTTP ${response.status}`)
    process.exit(response.status >= 500 ? 75 : 1)
  }
  return data
}

function line(ticket) {
  const attention = ticket.attention && !ticket.attention.answer ? `  等你回答 ${ticket.attention.id}：${ticket.attention.question}` : ''
  const report = ticket.report ? `  ${ticket.report.state}：${ticket.report.summary}` : ''
  return `${ticket.short}  ${ticket.stage.padEnd(14)}  ${ticket.project ?? '-'}  ${ticket.title}${ticket.direct ? '（Alma 直接做）' : ''}${report}${attention}`
}
const STATE = { working: '在做', idle: '停着', ended: '已结束' }
/** 多久以前：给人看的粗略说法。 */
function ago(at, now = Date.now()) {
  const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000))
  return minutes < 1 ? '刚刚' : minutes < 60 ? `${minutes} 分钟前` : minutes < 48 * 60 ? `${Math.round(minutes / 60)} 小时前` : `${Math.round(minutes / 1440)} 天前`
}
const oneLine = (text, limit = 120) => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > limit ? `${flat.slice(0, limit)}…` : flat }
/** 数据新不新：每台机器最后一次报上来是什么时候。同步悄悄坏了的话，从这里看得出来。 */
const freshness = received => Object.keys(received).length ? `数据截至：${Object.entries(received).map(([host, at]) => `${host} ${ago(at)}`).join('，')}` : '还没有任何机器报过开发进度（hook 装了吗：bruma hooks install）'
function lineHead(item) {
  return `${item.project}  ${item.branch || '（不在分支上）'}  ${STATE[item.state] ?? item.state}  ${ago(item.lastAt)}  ${item.latest.agent}${item.sessions > 1 ? `  ${item.sessions} 个会话` : ''}${item.ticket ? `  工单 ${item.ticket.short}` : ''}`
}
/** 续接一个会话的命令。 */
const resumeCommand = session => session.agent === 'codex' ? `codex resume ${session.session}` : `claude --resume ${session.session}`
function show(data, text) {
  console.log(flags.json ? JSON.stringify(data, null, 2) : text)
}

async function serve() {
  const config = loadHubConfig(flags.config)
  const [{ Hub }, { SqliteStore }, { startServer }] = await Promise.all([import('../server/hub/hub.ts'), import('../server/hub/sqlite.ts'), import('../server/hub/server.ts')])
  let judge, llm
  if ('model' in config.judge) {
    const [{ jevJudge }, { loadJevConfig }, { llmJudge, JUDGE_FALLBACK }] = await Promise.all([import('../server/hub/jev.ts'), import('../shared/jev-config.ts'), import('../server/hub/llm.ts')])
    // 大模型和 Jev 都经同一个模型网关，用同一份接入信息。
    const access = loadJevConfig()
    judge = jevJudge(access)
    llm = llmJudge({ baseUrl: access.baseUrl, apiKey: access.apiKey, model: config.judge.model, fallback: JUDGE_FALLBACK })
  } else judge = fixedJudge(config.judge)
  const store = new SqliteStore(config.db)
  const { ALERTS_ENV_FILE, alertsFeed, loadAlertsConfig } = await import('../server/hub/alerts.ts')
  const feed = loadAlertsConfig(config.alerts)
  const hub = new Hub({ owner: config.owner, projects: config.projects, judge, ...(llm ? { llm } : {}), store, waitMs: config.wait * 60_000, alertSources: config.alerts,
    ...(feed ? { alerts: alertsFeed(feed, config.alerts), alertTickets: feed.tickets } : {}) })
  let sender
  if (config.notify === 'alma') {
    const [{ almaChannel }, { Sender }] = await Promise.all([import('../server/hub/alma-channel.ts'), import('../server/hub/sender.ts')])
    sender = new Sender(hub.outbox, almaChannel())
  } else if (config.notify === 'apprise') {
    // 经收件服务的 /notify 转给 apprise：地址挨着拉告警的 /events，令牌也是同一把。
    if (!feed) { console.error(`notify: apprise 要经收件服务发，先配好告警的事件接口（${ALERTS_ENV_FILE} 的 ALERTS_URL、ALERTS_TOKEN）`); process.exit(2) }
    const [{ appriseChannel }, { Sender }, feishu] = await Promise.all([import('../server/hub/apprise-channel.ts'), import('../server/hub/sender.ts'), import('../server/hub/feishu.ts')])
    // 配了飞书应用：待决定发成按钮卡片，点了经长连接直接回到这里；别的通知照旧走 apprise。
    const channel = await feishu.withFeishu(hub, appriseChannel({ url: new URL('notify', feed.url).href, token: feed.token }), line => { console.error(line) })
    sender = new Sender(hub.outbox, channel)
  }
  const running = await startServer(hub, { port: config.port, agents: config.agents, ...(sender ? { sender } : {}), version: readVersion })
  const version = readVersion()
  console.log(`中台已启动：http://127.0.0.1:${running.port}${version ? `，版本 ${version.slice(0, 7)}` : '（开发目录，没有版本号）'}`)
  console.log(`数据库：${config.db}`)
  console.log(`认得的项目：${hub.projects.map(project => project.name).join('、') || '（还没有，等执行方扫描后报上来）'}`)
  console.log('model' in config.judge ? `判断器：Jev 初筛，大模型 ${config.judge.model} 判断` : `判断器：固定答案（只用于联调，什么都接）→ ${config.judge.project ?? '无项目'}，${config.judge.mode}`)
  console.log(config.notify === 'alma' ? '通知：待决定和结果由本机的 Alma 在主对话里说给你'
    : config.notify === 'apprise' ? `通知：经 ${new URL(feed.url).host} 的收件服务交给 apprise 发出去`
    : '通知：中台自己不发，只排在发件箱里（bruma outbox 看得到）')
  console.log(!feed ? '告警：没配事件接口（~/.config/bruma/alerts.env），不拉'
    : `告警：每分钟从 ${new URL(feed.url).host} 拉一次，${feed.tickets.length ? `${feed.tickets.join('、')} 开工单，其余只记账` : '只记账、不开单'}`)
  const stop = async () => { await running.close(); store.close(); process.exit(0) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

async function judgeOnce() {
  const [text] = need(1, '要判断的文字')
  const config = loadHubConfig(flags.config)
  const [{ jevJudge }, { loadJevConfig }, { llmJudge, DEFAULT_MODEL, JUDGE_FALLBACK }, { FILTER, ruled }] = await Promise.all([import('../server/hub/jev.ts'), import('../shared/jev-config.ts'), import('../server/hub/llm.ts'), import('../server/hub/assessor.ts')])
  const access = loadJevConfig()
  const model = 'model' in config.judge ? config.judge.model : DEFAULT_MODEL
  const request = { text, projects: config.projects }
  const timed = async ask => { const started = Date.now(); try { return { value: await ask(), ms: Date.now() - started } } catch (error) { return { error: error.message, ms: Date.now() - started } } }
  const percent = p => `${Math.round(p * 100)}%`
  const jev = await timed(() => jevJudge(access)(request))
  const filtered = jev.value && !jev.value.work.value && jev.value.work.p >= FILTER
  // 和中台一样：主模型不行换备用的；答出来的是哪个模型，看结论里的 model。
  const llm = filtered ? undefined : await timed(() => llmJudge({ baseUrl: access.baseUrl, apiKey: access.apiKey, model, fallback: JUDGE_FALLBACK })(request))
  const trigger = { id: 'probe', source: 'alma', threads: [{ source: 'alma', id: 'probe' }], actor: config.owner, human: true, at: new Date().toISOString(), text, meta: {} }
  const result = llm?.value && ruled({ evalId: 'probe', thread: {}, triggers: [trigger], strength: 'explicit', policyVersion: 'probe', tickets: [] }, llm.value, {})
  const j = jev.value
  const conclusion = filtered ? 'Jev 有把握这不是要做的事，筛掉了，没问大模型'
    : !result ? '判断器出错，这次没判成'
    : result.outcome.kind === 'accept' ? `接单「${result.outcome.title}」，项目 ${result.outcome.project ?? '无'}，方式 ${result.outcome.mode}`
    : result.unsure ? '拿不准，不接并通知你' : '不接'
  show({ jev, llm: llm ? { model, ...llm } : null, outcome: result?.outcome ?? null }, [
    j ? `Jev：${j.work.value ? '是' : '不是'}要做的事（${percent(j.work.p)}），项目 ${j.project.value ?? '无'}（${percent(j.project.p)}），方式 ${j.mode.value}（${percent(j.mode.p)}），${jev.ms} 毫秒`
      : `Jev 出错（${jev.error}），照样交给大模型`,
    ...(llm?.value ? [`大模型 ${llm.value.model}：${llm.value.work ? '是' : '不是'}要做的事，项目 ${llm.value.project ?? '无'}，方式 ${llm.value.mode}，${llm.value.sure ? '有把握' : '没把握'}，${llm.ms} 毫秒`,
      `标题：${llm.value.title || '（没给）'}`, `理由：${llm.value.reason || '（没给）'}`] : llm ? [`大模型出错：${llm.error}`] : []),
    `结论：${conclusion}`,
  ].join('\n'))
}

async function listen() {
  const query = new URLSearchParams(worker())
  let response
  try { response = await fetch(`${baseUrl()}/events?${query}`) }
  catch { console.error(`连不上中台（${baseUrl()}）。中台在本机就先运行 bruma serve；在别的机器上就看 Bruma.app（菜单栏的雁群图标）起的通道通不通。`); process.exit(75) }
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    for (let at = buffer.indexOf('\n\n'); at !== -1; at = buffer.indexOf('\n\n')) {
      const frame = buffer.slice(0, at); buffer = buffer.slice(at + 2)
      if (!frame.startsWith('data: ')) continue
      if (flags.json) { console.log(frame.slice(6)); continue }
      const event = JSON.parse(frame.slice(6))
      const where = event.host ? `［${event.host}］` : ''
      if (event.type === 'job') console.log(`有活了${where} ${event.ticketId.slice(0, 8)}  ${event.project ?? '-'}  ${event.mode ?? '-'}  ${event.title}`)
      else if (event.type === 'inputs') console.log(`有新输入${where} ${event.ticketId.slice(0, 8)}`)
      else if (event.type === 'notify') console.log('有通知等着说给你')
      else console.log(`可以收工${where} ${event.ticketId.slice(0, 8)}  ${event.reason}`)
    }
  }
  console.error('和中台的连接断了')
  process.exit(75)
}

const almaApi = () => (process.env.ALMA_API_URL ?? 'http://localhost:23001').replace(/\/+$/, '')
/** 执行方的设置：Bruma.app 起执行方时读它（bin/executor.mjs --settings）。 */
const SETTINGS = join(homedir(), '.local', 'share', 'bruma', 'executor.json')
const { readExecutor, workerMode, projectsRoot } = command === 'serve' ? {} : await import('../mac/hooks/settings.mjs')
const readText = file => { try { return readFileSync(file, 'utf8') } catch { return undefined } }
/** 执行方的设置：命令行没写的沿用上次的。 */
function executorSettings(before) {
  const previous = workerMode(before)
  const mode = flags.mode ?? previous ?? (flags.tunnel ? 'hub' : 'standalone')
  if (!['hub', 'standalone'].includes(mode)) throw new UsageError('--mode 要写 standalone 或 hub')
  if (mode === 'standalone' && flags.tunnel) throw new UsageError('--tunnel 只能用于 --mode hub')
  // 经 SSH 连远处中台时，执行方连本机的转发端口，中台那边仍是默认端口。
  const tunnel = flags.tunnel ? { host: flags.tunnel, local: DEFAULT_PORT, remote: DEFAULT_PORT } : before.tunnel
  const settings = { ...before, repo: REPO, worker: flags.worker ?? before.worker ?? 'mac-1', host: flags.host ?? before.host ?? 'mac',
    workRoot: flags['work-root'] ?? before.workRoot ?? join(homedir(), 'bruma-work'),
    projectsRoot: flags['projects-root'] === undefined && before.projectsRoot != null ? before.projectsRoot : projectsRoot(flags['projects-root']),
    log: join(homedir(), '.local', 'share', 'bruma', 'executor.log') }
  if (previous !== mode) settings.mode = mode
  if (mode === 'standalone') {
    delete settings.hub
    delete settings.tunnel
  } else {
    settings.hub = flags.tunnel ? `http://127.0.0.1:${DEFAULT_PORT}` : before.hub ?? baseUrl()
    if (tunnel) settings.tunnel = tunnel
  }
  return settings
}
/** Bruma.app（mac/app，菜单栏应用）：守着 SSH 通道和执行方进程（bin/executor.mjs）。设置在 executor.json。
 * install 头一次装好、登录自启；已经在跑的（发布时就是）只在 mac/app 变了才重建、换掉 .app，再发 SIGHUP 让执行方在进程里换代码，
 * Bruma.app 等执行方换完、手上的活都完了退出时，看到 .app 换了就自己退出，由 launchd 用新的重起。 */
async function app() {
  const [action] = need(1, 'install 或 remove')
  const { BUILD_ARGS, BUILD_ENV, APP_LABEL, agentPath, infoPlist, launchAgent, legacyHub, stamp, waitServiceStopped } = await import('../mac/cli/app.mjs')
  const { spawnSync } = await import('node:child_process')
  const share = join(homedir(), '.local', 'share', 'bruma')
  const agent = agentPath(homedir())
  const target = `gui/${process.getuid()}/${APP_LABEL}`
  const launchctl = (...args) => spawnSync('launchctl', args, { encoding: 'utf8' })
  if (action === 'remove') {
    launchctl('bootout', target)
    await waitServiceStopped(launchctl, target)
    rmSync(agent, { force: true })
    show({ ok: true }, '已停掉 Bruma.app、不再自启：执行方和通道也停了，要再起就跑 bruma app install')
    return
  }
  if (action !== 'install') throw new UsageError('app 后面写 install 或 remove')
  // 设置没写的沿用上次装的；代码从这份仓库取。
  // node 沿用上次的（还在的话）：发布时执行方的 PATH 和装的时候的终端不一样，重新找会找到另一个 node，平白算成设置变了
  const written = existsSync(SETTINGS) ? readFileSync(SETTINGS, 'utf8') : undefined
  const before = JSON.parse(written ?? '{}')
  const node = before.node && existsSync(before.node) ? before.node : (process.env.PATH ?? '').split(':').map(dir => join(dir, 'node')).find(file => existsSync(file)) ?? process.execPath
  const settings = { ...executorSettings(before), node }
  const local = workerMode(settings) === 'standalone'
  const text = JSON.stringify(settings, null, 2) + '\n'
  // executor.json 可能在应用启动后被手改；SIGHUP 只换代码，不重读设置。
  const state = launchctl('print', target)
  const appPid = result => /^\s*pid = (\d+)/m.exec(result.stdout)?.[1]
  const pid = appPid(state)
  const previousMode = workerMode(before)
  const switching = previousMode && previousMode !== workerMode(settings)
  // launchctl print 只有 113 明确表示服务未登记。
  if (state.status !== 113 && state.status !== 0) throw new Error('无法确认旧 Bruma.app 已停下，未改安装')
  const bundle = join(homedir(), 'Applications', 'Bruma.app'), staging = `${bundle}.new`
  const installed = readText(join(bundle, 'Contents', 'Resources', 'stamp'))
  if (pid) {
    let running
    try { running = JSON.parse(readFileSync(join(share, 'app-mode.json'), 'utf8')) }
    catch (error) {
      if (error.code === 'ENOENT' && !local && before.mode === undefined && previousMode === 'hub' && legacyHub(pid, bundle, installed, spawnSync)) {
        running = { pid: Number(pid), mode: 'hub' }
      }
    }
    if (running?.pid !== Number(pid) || running.mode !== workerMode(settings)) {
      throw new Error('无法核实 Bruma.app 的运行模式或与设置不符；等手上没活时先 bruma app remove，再明确指定 --mode 安装')
    }
  }
  if ((pid && text !== written) || (state.status === 0 && switching)) { console.error('Bruma.app 在跑，换设置要重起它，执行方手上的活会断：挑个没活的时候先 bruma app remove，再带新参数 bruma app install'); process.exit(1) }
  // 1. 构建：mac/app 没变（指纹记在装好的 .app 里）就不动。带 cgo 构建，拼成只有菜单栏图标的 .app，签本机用的临时签名；先拼在旁边。
  const want = stamp(join(REPO, 'mac', 'app'))
  const rebuild = installed !== want
  if (rebuild) {
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(join(staging, 'Contents', 'MacOS'), { recursive: true })
    mkdirSync(join(staging, 'Contents', 'Resources'), { recursive: true })
    const built = spawnSync('go', [...BUILD_ARGS, '-o', join(staging, 'Contents', 'MacOS', 'Bruma'), '.'], { cwd: join(REPO, 'mac', 'app'), env: { ...process.env, ...BUILD_ENV }, stdio: 'inherit' })
    if (built.status !== 0) { console.error('Bruma.app 构建失败（要 Go 和 Xcode 命令行工具），什么都没换'); process.exit(1) }
    copyFileSync(join(REPO, 'mac', 'app', 'Bruma.icns'), join(staging, 'Contents', 'Resources', 'Bruma.icns'))
    writeFileSync(join(staging, 'Contents', 'Info.plist'), infoPlist())
    writeFileSync(join(staging, 'Contents', 'Resources', 'stamp'), want)
    const signed = spawnSync('codesign', ['--force', '--sign', '-', staging], { encoding: 'utf8' })
    if (signed.status !== 0) { console.error(`Bruma.app 签名失败，什么都没换：${signed.stderr.trim()}`); process.exit(1) }
    // 先自检一次（起应用、画一次菜单栏就退出）：起不来的换上去，launchd 会反复拉起它，执行方一直离线
    const checked = spawnSync(join(staging, 'Contents', 'MacOS', 'Bruma'), ['--check'], { encoding: 'utf8', timeout: 30_000 })
    if (checked.status !== 0) { console.error(`新构建的 Bruma.app 起不来，什么都没换：${checked.stderr?.trim() || checked.error?.message || `退出码 ${checked.status}`}`); process.exit(1) }
  }
  // 2. 执行方的新代码要加载得起来：换上去才发现坏了，Bruma.app 一重起执行方就起不来（发布脚本见到失败会换回上一版）。
  const modules = (local ? ['mac/executor/standalone.mjs'] : ['mac/executor/mac.ts', 'mac/executor/critic.ts', 'shared/jev-config.ts']).map(file => pathToFileURL(join(REPO, file)).href)
  const loads = spawnSync(node, ['--input-type=module', '-e', `await Promise.all(${JSON.stringify(modules)}.map(url => import(url)))`], { encoding: 'utf8' })
  if (loads.status !== 0) { console.error(`执行方的代码加载不起来，什么都没换：\n${loads.stderr.trim()}`); process.exit(1) }
  // 切到独立前先让已挂的入口认识新模式。只换脚本，不挂新 hook，也不触发公开仓库查询。
  if (local) refreshHooks(share, true)
  // 3. 换上
  if (rebuild) { rmSync(bundle, { recursive: true, force: true }); renameSync(staging, bundle) }
  mkdirSync(share, { recursive: true })
  if (text !== written) {
    writeFileSync(`${SETTINGS}.new`, text, { mode: 0o600 })
    renameSync(`${SETTINGS}.new`, SETTINGS)
  }
  mkdirSync(dirname(agent), { recursive: true })
  writeFileSync(agent, launchAgent({ program: join(bundle, 'Contents', 'MacOS', 'Bruma'), log: join(share, 'app.log') }))
  const { localHealth } = local ? await import('../mac/executor/standalone.mjs') : {}
  const previous = local && localHealth(SETTINGS, settings)
  const started = state.status !== 0 ? launchctl('bootstrap', `gui/${process.getuid()}`, agent)
    : pid ? (process.kill(Number(pid), 'SIGHUP'), { status: 0 }) : launchctl('kickstart', target)
  if (started.status !== 0) { console.error(`launchd 没起 Bruma.app：${started.stderr.trim()}`); process.exit(1) }
  // 同版本重装也要看到新加载批次，不能拿旧心跳冒充这次成功。
  const version = readVersion()
  const ready = async () => {
    if (local) {
      const health = localHealth(SETTINGS, settings)
      const parent = appPid(launchctl('print', target))
      return health.online && health.parent === Number(parent) && health.version === (version ?? null) && health.generation !== previous.generation
    }
    const health = await fetch(`${settings.hub}/health`, { signal: AbortSignal.timeout(3_000) }).then(response => response.json()).catch(() => undefined)
    return health?.executors?.some(item => item.worker === settings.worker && item.host === settings.host && item.version === version)
  }
  for (let i = 0; i < 60; i++) {
    if (await ready()) {
      const done = !pid ? 'Bruma.app 已起来、登录自启' : rebuild ? '执行方在进程里换上了这份代码；Bruma.app 换了新构建的版本（自检过），执行方手上空了它自己重起' : '执行方在进程里换上了这份代码'
      show({ settings, app: bundle, rebuilt: rebuild }, `${done}：${settings.worker}@${settings.host} ${local ? '本机独立，任务发现已启动' : `连着中台 ${settings.hub}`}\n设置：${SETTINGS}，日志：${settings.log}、${join(share, 'app.log')}`)
      return
    }
    await new Promise(resolve => setTimeout(resolve, 1_000))
  }
  console.error(`60 秒内没等到 ${settings.worker}@${settings.host} 以这份代码${version ? `（${version.slice(0, 7)}）` : ''}${local ? '在本机启动' : '连上中台'}：看 ${join(share, 'app.log')} 和 ${settings.log}`)
  process.exit(1)
}

function refreshHooks(share, existingOnly) {
  const entries = ['guard.mjs', 'sync.mjs'].filter(name => !existingOnly || existsSync(join(share, name)))
  if (!entries.length) return
  // 先更新共用依赖；逐个原子替换，避免并发启动读到写了一半的脚本。
  for (const name of ['settings.mjs', 'handoff.mjs', ...entries]) {
    const target = join(share, name)
    copyFileSync(join(REPO, 'mac', 'hooks', name), `${target}.new`)
    renameSync(`${target}.new`, target)
  }
}

/** 三处 hook 配置：agent 没装（目录不在）就跳过。`sync` 是同步脚本认这个 agent 用的名字，Alma 不写代码所以不同步；`docs` 挂四件套自审提醒。 */
const hookFiles = () => [
  { agent: 'Claude Code', file: join(homedir(), '.claude', 'settings.json'), kind: 'pre', sync: 'claude', docs: true },
  { agent: 'Codex', file: join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'hooks.json'), kind: 'pre', sync: 'codex' },
  { agent: 'Alma', file: join(homedir(), '.config', 'alma', 'hooks.json'), kind: 'alma' },
]
/** PATH 里的 node（不解开软链：Homebrew 升级 Node 后软链还在，实际路径会变）。Alma 起 hook 时 PATH 只有系统目录，所以写绝对路径。 */
function nodePath() {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    const candidate = join(dir, 'node')
    try { if (dir && statSync(candidate).isFile()) return candidate } catch {}
  }
  return process.execPath
}
/** 推送前查私有词：装进项目根下 GitHub 上公开的仓库（见 mac/cli/push-check.ts）；装不成不挡别的 hook。 */
async function pushChecks(action, script) {
  const { execFile } = await import('node:child_process')
  const run = (command, args, cwd) => new Promise((done, fail) => execFile(command, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 24 }, (error, stdout, stderr) => error ? fail(new Error(String(stderr || error.message).trim())) : done(stdout)))
  const { installPushChecks, removePushChecks } = await import('../mac/cli/push-check.ts')
  const { localSettings } = await import('../mac/hooks/settings.mjs')
  const io = { home: homedir(), settings: localSettings(), node: nodePath(), script, git: (dir, args) => run('git', args, dir),
    visibility: repo => run('gh', ['api', `repos/${repo}`, '--jq', '.visibility']) }
  try { return action === 'install' ? await installPushChecks(io) : await removePushChecks(io) }
  catch (error) { return [`推送前检查没${action === 'install' ? '装' : '摘'}成：${error instanceof Error ? error.message : error}`] }
}
/** 执行点拦截、开发进度同步、四件套自审提醒：把 mac/hooks/ 下的 guard.mjs、sync.mjs（和它们共用的 handoff.mjs）、docs-check.mjs 复制到固定位置，在 hook 配置里挂上（或摘下）。改了这几个文件要重装。 */
async function hooks() {
  const local = workerMode(readExecutor()) === 'standalone'
  const [action] = need(1, 'install 或 remove')
  if (action !== 'install' && action !== 'remove') throw new UsageError('hooks 后面写 install 或 remove')
  const { DOCS_CHECK_PATH, GUARD_NAME, GUARD_PATH, SYNC_PATH, withAlma, withDocsCheck, withPreToolUse, withSync, withoutAlma, withoutDocsCheck, withoutPreToolUse, withoutSync } = await import('../mac/hooks/hooks.mjs')
  const guard = join(homedir(), GUARD_PATH)
  const sync = join(homedir(), SYNC_PATH)
  const docs = join(homedir(), DOCS_CHECK_PATH)
  const command = `"${nodePath()}" "${guard}"`
  const done = []
  // 先放好脚本再挂 hook，免得 hook 指向一个还不存在的文件。
  if (action === 'install') {
    mkdirSync(dirname(guard), { recursive: true })
    const source = join(dirname(fileURLToPath(import.meta.url)), '..', 'mac', 'hooks')
    refreshHooks(dirname(guard), false)
    copyFileSync(join(source, 'docs-check.mjs'), docs)
    // 推送前查私有词：公开仓库的 pre-push 跑它（装在哪见 pushChecks）。
    copyFileSync(join(source, 'private-words.mjs'), join(dirname(guard), 'private-words.mjs'))
    const { ensureIgnored } = await import('../mac/cli/worker.mjs')
    done.push(...await ensureIgnored(local ? ['.worktrees/', '.bruma/'] : ['.worktrees/']))
  }
  for (const { agent, file, kind, sync: name, docs: checked } of hookFiles()) {
    const detach = local && kind === 'alma' && action === 'install'
    if (detach && !existsSync(file)) continue
    if (!existsSync(dirname(file))) { done.push(`${agent}：没装，跳过`); continue }
    let config = {}
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8')
      try { config = text.trim() ? JSON.parse(text) : {} } catch { throw new Error(`${file} 不是合法的 JSON，没有改动它；先修好再装`) }
      if (detach && !text.includes(GUARD_NAME)) continue
      writeFileSync(`${file}.bruma-bak`, text)
    }
    const guarded = action === 'install' && !detach ? (kind === 'pre' ? withPreToolUse(config, command) : withAlma(config, command))
      : (kind === 'pre' ? withoutPreToolUse(config) : withoutAlma(config))
    const synced = !name ? guarded : action === 'install' ? withSync(guarded, `"${nodePath()}" "${sync}" ${name}`, { rewake: !local && name === 'claude' }) : withoutSync(guarded)
    const next = !checked ? synced : action === 'install' ? withDocsCheck(synced, `"${nodePath()}" "${docs}"`) : withoutDocsCheck(synced)
    writeFileSync(file, JSON.stringify(next, null, 2) + '\n')
    done.push(`${agent}：${action === 'install' && !detach ? '已挂上' : '已摘下'}${name ? local ? '拦截和本机交接' : '拦截和同步' : '拦截'}${checked ? '、四件套自审提醒' : ''}（${file}）`)
  }
  done.push(...await pushChecks(action, join(dirname(guard), 'private-words.mjs')))
  if (action === 'install') {
    const { localSettings } = await import('../mac/hooks/settings.mjs')
    const mine = localSettings()
    done.push(`拦截规则：${guard}`, local ? '仅本机交接，不上传开发进度' : `同步脚本：${sync}（只同步 ${mine.projects} 下 origin 在 ${mine.owners.length ? mine.owners.join('、') : 'GitHub'} 下的仓库${mine.exclude.length ? `，不含 ${mine.exclude.join('、')}` : ''}；改这些写 ${SETTINGS}）`,
      'Codex 的 hook 要信任一次才生效：打开 codex，输入 /hooks，信任 bruma 那几条（没信任时它会悄悄跳过，不提示）。',
      '执行方起的无头 codex 自带跳过信任的参数，不用管。')
  } else { for (const path of [guard, sync, join(dirname(guard), 'handoff.mjs'), join(dirname(guard), 'settings.mjs'), join(dirname(guard), 'private-words.mjs'), docs]) rmSync(path, { force: true }) }
  show({ ok: true, done }, done.join('\n'))
}

async function localCommand() {
  const settings = readExecutor()
  if (workerMode(settings) !== 'standalone') throw new UsageError(`bruma ${command} 只用于本机独立模式`)
  const { changeProject, confirmProject, setWorkerEnabled } = await import('../mac/cli/worker.mjs')
  const { cicd, discoverLocal } = await import('../mac/executor/local-projects.mjs')
  const { localHealth } = await import('../mac/executor/standalone.mjs')
  const [action, arg] = rest
  const allowed = ['json']
  if (command === 'project' && ['register', 'migrate'].includes(action)) allowed.push('description')
  if (command === 'project' && action === 'register') allowed.push('integration', 'check', 'publish', 'draft')
  if (command === 'project' && action === 'migrate') allowed.push('untrack')
  if (command === 'project' && ['register', 'confirm', 'migrate'].includes(action)) allowed.push('confirm-external-owner')
  if (command === 'ship') allowed.push('wait')
  const invalid = Object.keys(flags).find(key => !allowed.includes(key))
  if (invalid) throw new UsageError(`bruma ${command} ${action} 不接受 --${invalid}`)
  if (command === 'worker') {
    if (rest.length !== 2 || action !== 'cicd' || !['on', 'off', 'status'].includes(arg)) throw new UsageError('用法：bruma worker cicd on|off|status')
    if (arg !== 'status') setWorkerEnabled(arg === 'on', SETTINGS)
  } else if (action !== 'list') {
    if (rest.length > 2 || !['register', 'unregister', 'confirm', 'migrate'].includes(action)) throw new UsageError('用法：bruma project register|unregister|confirm|migrate [目录]')
    const options = { ...flags, settingsPath: SETTINGS, confirmExternalOwner: flags['confirm-external-owner'] }
    const result = action === 'confirm' ? await confirmProject(settings, arg ?? process.cwd(), options)
      : await changeProject(settings, action, arg ?? process.cwd(), options)
    writeFileSync(join(dirname(SETTINGS), 'projects.changed'), '', { mode: 0o600 })
    return show(result, `${result.repo ?? result.name}：${result.message}（${result.path}）`)
  } else if (rest.length !== 1) throw new UsageError('用法：bruma project list')
  const control = cicd(SETTINGS), health = localHealth(SETTINGS, settings)
  const lines = [`本机执行方${health.online ? '在线' : '离线'}，CI/CD 总开关${control.error ? '异常' : control.enabled ? '开' : '关'}，${control.reason}`]
  if (health.online) lines.push(`最近发现：${health.scan.lastScan ? new Date(health.scan.lastScan).toISOString() : '尚未完成'}，登记 ${health.scan.registered ?? '未知'}，${health.scan.error ?? health.scan.status}`)
  if (health.online) {
    for (const [repo, target] of Object.entries(health.branches ?? {})) lines.push(`${repo}：GitHub ${target.branch}@${target.base.slice(0, 8)}`)
    for (const task of health.tasks ?? []) {
      const progress = task.state === 'paused' || task.state === 'cancelled' || task.state === 'verify'
        ? [task.writes?.length && `已写：${task.writes.join('、')}`, task.sent && `已发出：${task.sent.sha.slice(0, 8)}`, task.remaining?.length && `待对账或继续：${task.remaining.join('、')}`].filter(Boolean) : []
      lines.push([`${task.repo}${task.number ? `#${task.number}` : ''}@${(task.head ?? task.merge).slice(0, 8)} ${task.state}：${task.reason}${task.stopping ? `，将停止：${task.stopping}` : ''}`, ...progress].join('；'))
    }
  }
  const data = { cicd: control, health }
  if (control.error) process.exitCode = 1
  if (command === 'project') {
    const { projects, problems } = await discoverLocal(settings)
    for (const p of projects) {
      p.runnable = !!(p.runnable && control.enabled && health.online && health.cicd.runnable)
      p.cdRunnable = !!(p.cdRunnable && control.enabled && health.online && health.cicd.cdRunnable)
    }
    for (const p of projects) {
      lines.push(`${p.repo ?? '本机'}（${p.name}，默认分支 ${p.defaultBranch ?? '未知'}） ${p.registered ? '已登记' : p.state === 'disabled' ? '已注销' : '未登记'}，CI ${p.runnable ? '可运行' : (p.ci || p.configuredCI) ? '已配置，暂停' : '无'}，CD ${p.cdRunnable ? '可运行' : (p.cd || p.configuredCD) ? '已配置，暂停' : '无'} · ${p.path}`)
      if (p.configState === 'draft') lines.push(`  配置待补全（骨架） · ${p.intendedIntegration}`)
      const s = p.pendingSummary
      if (s) lines.push(`  配置待人工确认 · ${s.integration} · 检查 ${s.checkStages.join('、') || '无'} ${s.checkCommands.join('、')} · 评估 ${s.evaluateStage || '无'} ${s.evaluateCommand} ${s.evaluateDir} ${s.evaluateJunit} · 核心路径 ${s.criticalPaths.join('、') || '无'}${s.confirmPaths?.length ? ` · 高风险路径 ${s.confirmPaths.join('、')}` : ''} · 合并 ${s.merge || '无'} · 发布 ${s.publish || '无'}`)
    }
    for (const p of problems) lines.push(`配置错误 ${p.path}：${p.error}`)
    Object.assign(data, { projects, problems })
  }
  show(data, lines.join('\n'))
}

const commands = {
  serve,
  project: localCommand,
  worker: localCommand,
  async dispute() {
    const [pr] = need(1, 'owner/repo#PR')
    if (!/^[\w.-]+\/[\w.-]+#\d+$/.test(pr)) throw new UsageError('PR 格式应为 owner/repo#编号')
    const required = ['head', 'eval-ref', 'test-id', 'kind', 'scenario', 'expect', 'failure']
    const missing = required.filter(name => !flags[name]?.trim())
    if (missing.length) throw new UsageError(`bruma dispute 缺少：${missing.map(name => '--' + name).join('、')}`)
    if (!flags['evidence-file'] && !flags.evidence) throw new UsageError('bruma dispute 需要 --evidence-file <文件>')
    let evidence = flags.evidence?.trim()
    if (flags['evidence-file']) {
      try { evidence = readFileSync(absolute(flags['evidence-file']), 'utf8').trim() }
      catch (error) { throw new UsageError(`读争议证据文件失败：${error instanceof Error ? error.message : error}`) }
    }
    if (!evidence) throw new UsageError('争议证据文件是空的')
    const test = { testId: flags['test-id'], kind: flags.kind, scenario: flags.scenario, expect: flags.expect, failure: flags.failure }
    const dispute = { pr, head: flags.head, evalRef: flags['eval-ref'], test, evidence }
    const [ownerRepo, number] = pr.split('#')
    const comment = '<!-- bruma:dispute -->\n' + JSON.stringify(dispute)
    try {
      execFileSync('gh', ['api', `repos/${ownerRepo}/issues/${number}/comments`, '-f', 'body=' + comment], { stdio: 'ignore' })
    } catch (error) { throw new UsageError(`提交 PR 争议评论失败：${error instanceof Error ? error.message : error}`) }
    await call('POST', '/notices', { key: `${pr}|evaluator-dispute|${flags.head}|${test.testId}`, text: `评估测试争议申请：${pr} 的 ${test.testId}。\n\n作者证据：${evidence}`,
      pr, tone: 'failure', approve: flags.head, approval: { reason: 'evaluator-dispute', evalRef: flags['eval-ref'], evidence, evidenceFiles: { '争议证据.md': evidence }, tests: [test] } })
    console.log(`已提交 ${pr} 的 ${test.testId} 争议及证据，当前会话暂停等待 haze 裁决。`)
    const key = `${pr}|${flags.head}|${test.testId}`
    while (true) {
      const { approvals } = await call('GET', '/approvals/all')
      const decision = approvals.find(item => `${item.pr}|${item.head}|${item.testId}` === key && item.reason === 'evaluator-dispute')
      if (decision) {
        show({ ok: true, pr, testId: test.testId, decision: decision.decision }, `争议已裁定：${decision.decision}。${decision.rationale ?? ''}`)
        return
      }
      await new Promise(resolve => setTimeout(resolve, 30_000))
    }
  },
  async ship() {
    const { BIG_LINES, ShipError, handedNotice, ship } = await import('../mac/cli/ship.ts')
    const { execFile, spawn } = await import('node:child_process')
    const top = await new Promise(resolve => execFile('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }, (error, stdout) => resolve(error ? '' : stdout.trim())))
    if (!top) { console.error('要在一个 git 仓库里运行'); process.exit(2) }
    const run = (command, args, cwd = top) => new Promise((resolve, reject) => {
      execFile(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => error ? reject(new Error((stderr || error.message).trim())) : resolve(stdout))
    })
    const io = {
      git: (args, cwd) => run('git', args, cwd), gh: args => run('gh', args, homedir()), say: line => console.log(line),
      discard: async path => { (await import('../mac/executor/cleanup.ts')).toTrash(path) },
      // 检查用和交付同一个命令；boxci 就在这个命令旁边，不靠 PATH 找。
      check: stages => new Promise(resolve => spawn(process.execPath, [join(REPO, 'bin', 'boxci.mjs'), 'run', ...stages], { cwd: top, stdio: 'inherit' }).on('close', code => resolve(code ?? 1))),
    }
    const { noteShipment, shipBlocked } = await import('../mac/cli/shipment.ts')
    const parent = pane => new Promise(resolve => execFile('hc', ['get', '--json', pane.replace(/^hc:/, '')], { encoding: 'utf8', timeout: 10_000 }, (error, stdout) => {
      try { const up = error ? undefined : JSON.parse(stdout).parent; resolve(up ? `hc:${up}` : undefined) } catch { resolve(undefined) }
    }))
    const dispatch = { terminal: process.env.HC_TERMINAL_ID, parent }
    // herdr 里别的会话派的活：派活方说“提交”之前不交付（还有要用户定的事就先别上线）。
    if (!flags.dry) {
      const blocked = await shipBlocked(dispatch).catch(() => undefined)
      if (blocked) { console.error(blocked); process.exit(4) }
    }
    try {
      const done = await ship(io, defined({ full: flags.full, dry: flags.dry, message: flags.message, title: flags.title, bodyFile: flags['body-file'] ? absolute(flags['body-file']) : undefined, big: flags.big }))
      if (done.kind === 'landed') console.log(`已合入 ${done.base}（${done.commit.slice(0, 7)}）。${done.publishes ? '执行方接下来发布并核对线上版本，上线了会通知。' : ''}${done.cleaned ? `\n${done.cleaned}。` : ''}`)
      else if (done.kind === 'handed') console.log(handedNotice(done.url, done.opened))
      if (done.kind === 'landed' || done.kind === 'handed') {
        // herdr 里别的会话派的活：记下来，上线、没成、超时由执行方告诉派活的会话。记不成不影响这次提交。
        const noted = await noteShipment(done, dispatch).catch(() => undefined)
        if (noted) console.log(`派这件活的是终端 ${noted.dispatcher}：上线、没成或 2 小时还没上线时，执行方会发消息告诉它。`)
      }
      else if (done.kind === 'needs-pr') {
        console.log(`分支 ${done.branch} 已推上去。这次要带上 PR 说明：把说明写进一个文件（要做的事、怎么验证的、假设和放弃的方案；审查拿它当验收标准），再跑 bruma ship --body-file <文件>${flags.full ? ' --full' : ''}${flags.big ? ' --big "<和这次一样的理由>"' : ''}。`)
        process.exit(3)
      }
      else if (done.kind === 'big') {
        console.log(`这次代码改动 ${done.lines} 行（不算测试和文档），超过 ${BIG_LINES} 行，先没提交：一次审这么多很难看全，1000 行以上的 PR 平均要审近 3 轮。`
          + `按“能单独上线”拆成几次提交、分别 ship；确实拆不开，带上 --big "<为什么拆不开>" 再跑，理由会写进 PR 说明给审查看。`)
        process.exit(5)
      }
    } catch (error) {
      if (!(error instanceof ShipError)) throw error
      console.error(error.message); process.exit(1)
    }
  },
  async health() {
    const settings = readExecutor()
    if (workerMode(settings) === 'standalone') {
      const { localHealth } = await import('../mac/executor/standalone.mjs')
      const health = localHealth(SETTINGS, settings)
      console.log(JSON.stringify(health))
      if (!health.online) process.exitCode = 1
      return
    }
    const { released } = await import('../server/hub/server.ts')
    const data = await call('GET', '/health')
    const version = released(data)
    // 交付读最后一行 JSON 里的 version；说不出时照样输出各方版本，核对失败的通知里看得到差在哪。
    console.log(JSON.stringify({ ...(version ? { version } : {}), hub: data.version ?? null, executors: data.executors ?? [] }))
  },
  async init() {
    const { InitError, initProject } = await import('../mac/cli/init.ts')
    const { execFile } = await import('node:child_process')
    const run = (command, args, cwd) => new Promise((resolve, reject) => {
      execFile(command, args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => error ? reject(new Error(`${command} ${args.join(' ')} 失败：${(stderr || error.message).trim()}`)) : resolve(stdout))
    })
    try {
      const { localSettings } = await import('../mac/hooks/settings.mjs')
      const mine = localSettings()
      const { root, done } = await initProject({ cwd: process.cwd(), projectsRoot: flags['projects-root'] === undefined ? mine.projects : projectsRoot(flags['projects-root']), owners: mine.owners, exclude: mine.exclude, description: flags.description, run })
      show({ root, done }, done.join('\n'))
    } catch (error) { if (error instanceof InitError) throw new UsageError(error.message); throw error }
  },
  app,
  hooks,
  judge: judgeOnce,
  listen,
  async track() {
    const [text] = need(1, '他的原话')
    const { ticket } = await call('POST', '/tracked', defined({ text, id: flags.id, title: flags.title, project: flags.project, conversation: flags.conversation }))
    show({ ticket }, `已登记 ${ticket.short}：${ticket.title}（项目 ${ticket.project ?? '无'}）`)
  },
  async request() {
    const [text] = need(1, '你的原话')
    const data = await call('POST', '/requests', defined({ text, id: flags.id, title: flags.title, conversation: flags.conversation }))
    const why = { notWork: '判断这不是一件要执行的事，没有接', judgeFailed: '判断器出错，这次没判成，稍后可以再交一次', notOwner: '这条消息不是你本人发的，没有接' }
    const code = data.decision?.reason?.[0]?.code
    show(data, data.result === 'duplicate' ? '这条消息之前交过了，没有重复记'
      : data.ticket ? `已接单 ${data.ticket.short}：${data.ticket.title}（项目 ${data.ticket.project ?? '无'}，方式 ${data.ticket.mode ?? '-'}）`
      : data.say?.length ? data.say.join('\n')
      : data.decision ? (why[code] ?? `没接：${code}`) : '已收下，还没判完')
  },
  async answer() {
    const [attention, option] = need(2, '待决定编号 和 选项')
    const data = await call('POST', '/answers', defined({ attention, option, id: flags.id, conversation: flags.conversation }))
    show(data, `已记下：${option}。工单 ${data.ticket.short} 继续`)
  },
  async outbox() {
    const data = await call('GET', '/outbox')
    show(data, data.messages.length ? data.messages.map(message => `${message.id}  ${message.kind}\n${message.text.replace(/^/gm, '    ')}`).join('\n') : '没有待发的通知')
  },
  async sent() {
    const [id] = need(1, '通知编号')
    show(await call('POST', `/outbox/${encodeURIComponent(id)}/sent`), '已记下')
  },
  async claim() {
    const data = await call('POST', '/jobs/claim', worker())
    show(data, data.job ? [`领到 ${data.job.ticketId.slice(0, 8)}（派工 ${data.job.assignmentId.slice(0, 8)}）：${data.job.title}`,
      `要做的事：${data.job.scope}`, `项目：${data.job.project ?? '无'}  方式：${data.job.mode ?? '-'}  agent：${data.job.agent}${data.job.model ? `（${data.job.model}）` : ''}  目录：${data.job.path ?? '-'}`].join('\n') : '现在没有可领的活')
  },
  async started() {
    const [ticket] = need(1, '工单编号')
    const execution = defined({ host: flags.host, session: flags.session, branch: flags.branch, directory: flags.directory, agent: flags.agent })
    const data = await call('POST', `/tickets/${ticket}/started`, Object.keys(execution).length ? { execution } : {})
    show(data, line(data.ticket))
  },
  async inputs() {
    const [ticket] = need(1, '工单编号')
    const data = await call('POST', `/tickets/${ticket}/inputs`)
    show(data, data.inputs.length ? data.inputs.map(input => `[${input.kind}${input.human ? '，人写的' : ''}] ${input.text ?? ''}`).join('\n') : '没有新输入')
  },
  async report() {
    const [ticket, state, summary] = need(3, '工单编号、状态、摘要')
    const data = await call('POST', `/tickets/${ticket}/report`, defined({ state, summary, question: flags.question, options: flags.option, fallback: flags.default }))
    show(data, line(data.ticket))
  },
  async lines() {
    const data = await call('GET', `/lines${flags.all ? '?all' : ''}`)
    show(data, [...data.lines.flatMap(item => [lineHead(item),
      ...(item.latest.prompt ? [`    你：${oneLine(item.latest.prompt)}`] : []), ...(item.latest.reply ? [`    它：${oneLine(item.latest.reply)}`] : [])]),
    ...(data.lines.length ? [] : ['最近两周没有开发会话的记录']), freshness(data.received)].join('\n'))
  },
  async line() {
    const [project] = need(1, '项目名')
    const data = await call('GET', `/lines/${encodeURIComponent(project)}${flags.all ? '?all' : ''}`)
    const out = [`项目 ${data.project}`]
    for (const notes of data.notes) {
      if (notes.roadmap) out.push('', `当前主线（ROADMAP，${ago(notes.roadmapAt)}更新）：`, notes.roadmap.replace(/^/gm, '  '))
    }
    for (const item of data.lines) {
      out.push('', lineHead(item))
      for (const session of item.sessions) {
        out.push(`  会话 ${session.agent}（${STATE[session.state] ?? session.state}，${ago(session.lastAt)}，共 ${session.turnCount} 轮）  目录 ${session.cwd}`, `  续接：${resumeCommand(session)}`)
        for (const turn of session.turns.slice(-5)) {
          if (turn.prompt) out.push(`    你：${oneLine(turn.prompt, 300)}`)
          if (turn.reply) out.push(`    它：${oneLine(turn.reply, 300)}`)
        }
      }
    }
    if (!data.lines.length) out.push('', '最近两周没有开发会话（加 --all 看全部）')
    for (const notes of data.notes) {
      const files = Object.keys(notes.memory ?? {})
      if (!files.length) continue
      out.push('', `记忆（${files.length} 个文件，${ago(notes.memoryAt)}更新；内容加 --json 看）：`, (notes.memory['MEMORY.md'] ?? files.join('\n')).trim().replace(/^/gm, '  '))
    }
    out.push('', freshness(data.received))
    show(data, out.join('\n'))
  },
  async digest() {
    const data = await call('POST', '/digest', flags.peek ? { peek: true } : {})
    show(data, data.text)
  },
  /** 续接在本机做：会话记在哪台机器上，就得在哪台机器上续。 */
  async resume() {
    const [project] = need(1, '项目名')
    const data = await call('GET', `/lines/${encodeURIComponent(project)}${flags.all ? '?all' : ''}`)
    const [{ ResumeError, pick, resume }, { hcHerdr }, { runCommand }, { almaSleep, waking }] = await Promise.all([import('../mac/executor/resume.ts'), import('../mac/executor/herdr.ts'),
      import('../mac/executor/mac.ts'), import('../mac/executor/sleep.ts')])
    try {
      const { branch, session } = pick(data.lines, flags.branch)
      // 原窗口被 Alma 休眠了就叫醒它接着用，不另开一个续同一个会话。
      const { pane, reused } = await resume(waking(hcHerdr(runCommand), almaSleep(almaApi())), session, { host: flags.host ?? 'mac', exists: existsSync })
      // 向 Alma 核对：它列不出来，手机上就看不到。新开的会话 Alma 要过几秒才列得出，所以多看几次。
      let listed
      for (let tries = 0; tries < 8 && !listed; tries += 1) {
        if (tries) await new Promise(resolve => setTimeout(resolve, 1000))
        listed = await fetch(`${almaApi()}/api/herdr/workspaces`, { signal: AbortSignal.timeout(3000) }).then(response => response.json())
          .then(body => body.workspaces.flatMap(workspace => workspace.chats).some(chat => chat.pane_id === pane), () => undefined)
        if (listed === undefined) break
      }
      show({ pane, reused, project: data.project, branch, session, listed: listed ?? null }, [
        `${reused ? '这个会话已经在 herdr 里开着' : '已在 herdr 里续上'}：${data.project} ${branch || '（不在分支上）'}，会话 ${pane}（${session.agent}，目录 ${session.cwd}）`,
        listed === false ? 'Alma 里没列出这个会话，手机上可能看不到；在 Mac 上用 hc attach 能进去。' : listed === undefined ? '没能向 Alma 核对它看不看得到这个会话。' : '在 Alma 或手机的 herdr 里就能接着做。',
        ...(reused ? [] : ['原来那个窗口如果还开着，别两边同时在同一个会话里说话。']),
      ].join('\n'))
    } catch (error) {
      if (error instanceof ResumeError) { console.error(error.message); process.exit(1) }
      throw error
    }
  },
  async tickets() {
    const data = await call('GET', `/tickets${flags.all ? '?all' : ''}`)
    show(data, data.tickets.length ? data.tickets.map(line).join('\n') : '没有工单')
  },
  async alerts() {
    const data = await call('GET', '/alerts')
    const opened = data.items.flatMap(item => item.opened.map(open => ({ ...open, item: item.item, project: item.project }))).sort((a, b) => b.at.localeCompare(a.at))
    const open = data.items.filter(item => item.open.length)
    show(data, !data.items.length ? '还没收到过告警' : [
      `开单 ${opened.length} 张（真开了 ${opened.filter(item => item.ticketId).length} 张，其余只记了“本来会开”）`,
      ...opened.map(item => `  ${ago(item.at)}  ${item.item} → ${item.project}  ${item.ticketId ? `工单 ${item.ticketId.slice(0, 8)}` : '只记账'}  ${oneLine(item.title)}`),
      `还没恢复 ${open.length} 项`,
      ...open.map(item => `  ${item.item}  ${oneLine(item.open.filter(Boolean).join('、'))}`),
      '各告警项',
      ...data.items.map(item => `  ${item.item}（${item.source}）  ${item.project ? `会开单 → ${item.project}` : '只记账'}  收到 ${item.events} 条${item.lastAt ? `  最近 ${ago(item.lastAt)}` : ''}`),
    ].join('\n'))
  },
  async ticket() {
    const [ticket] = need(1, '工单编号')
    console.log(JSON.stringify((await call('GET', `/tickets/${ticket}`)).ticket, null, 2))
  },
  async retry() {
    const [ticket] = need(1, '工单编号')
    const data = await call('POST', `/tickets/${ticket}/retry`)
    show(data, line(data.ticket))
  },
  async stop() {
    const [ticket] = need(1, '工单编号')
    const data = await call('POST', `/tickets/${ticket}/stop`, defined({ reason: flags.reason }))
    show(data, line(data.ticket))
  },
}

if (flags.help || !command) {
  console.log(USAGE)
  process.exit(command || flags.help ? 0 : 2)
}
if (!Object.hasOwn(commands, command) && !['pending', 'approve'].includes(command)) {
  console.error(`没有 ${command} 这个命令\n\n${USAGE}`)
  process.exit(2)
}
try {
  if (command === 'pending' && workerMode(readExecutor()) === 'standalone') {
    const settings = readExecutor()
    const { localHealth } = await import('../mac/executor/standalone.mjs')
    const health = localHealth(SETTINGS, settings)
    const pending = (health.tasks ?? []).filter(task => task.state === 'manual')
    const data = { pending }
    const format = task => {
      const d = task.decision
      const lines = [`${task.repo}${task.number ? `#${task.number}` : ''}：${task.reason}`]
      if (d?.id) lines.push(`  裁决编号：${d.id}${d.testId ? `  测试：${d.testId}` : ''}${d.expires ? `  截止：${new Date(d.expires).toISOString()}` : ''}`)
      if (d?.evidence) lines.push(`  证据：${oneLine(d.evidence, 180)}`)
      if (d?.id) lines.push(`  操作：bruma approve ${d.id}  或  bruma approve ${d.id} --reject`)
      return lines.join('\n')
    }
    console.log(flags.json ? JSON.stringify(data) : pending.length ? pending.map(format).join('\n') : '没有待裁决任务')
    if (!health.online) throw Object.assign(new Error('本机 Worker 不在线，请先启动 Bruma.app 或检查 bruma health'), { exit: 75 })
    process.exit(0)
  }
  if (command === 'approve' && workerMode(readExecutor()) === 'standalone') {
    const settings = readExecutor()
    const { shipGate } = await import('../mac/executor/task-scheduler.mjs')
    shipGate(SETTINGS, true)
    const { localHealth } = await import('../mac/executor/standalone.mjs')
    const health = localHealth(SETTINGS, settings)
    if (!health.online) throw Object.assign(new Error('本机 Worker 不在线，请先启动 Bruma.app 或检查 bruma health'), { exit: 75 })
    const [target] = need(1, '裁决编号或 owner/repo#PR')
    const pending = (health.tasks ?? []).filter(task => task.state === 'manual' && task.decision?.id)
    const prMatch = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(target)
    const matches = prMatch
      ? pending.filter(task => task.repo === prMatch[1].toLowerCase() && task.number === Number(prMatch[2]))
      : pending.filter(task => task.decision.id === target || (target.length >= 8 && task.decision.id.startsWith(target)))
    if (!matches.length) throw new UsageError(`没有找到匹配的待裁决项：${target}（运行 bruma pending 查看）`)
    if (matches.length > 1) throw new UsageError(`匹配到多条待裁决项，请写完整裁决编号（运行 bruma pending 查看）`)
    const [task] = matches
    const choice = flags.reject ? 'reject' : 'approve'
    const { callWorker } = await import('../mac/cli/worker-ipc.mjs')
    const result = await callWorker(health, { action: 'decide', repo: task.repo, key: task.key, id: task.decision.id, choice })
    show(result, `${task.repo}#${task.number}：已${choice === 'approve' ? '批准' : '拒绝'} → ${result.task.state}，${result.task.reason}`)
    process.exit(0)
  }
  if (command === 'dispute' && workerMode(readExecutor()) === 'standalone') {
    const settings = readExecutor()
    const { shipGate } = await import('../mac/executor/task-scheduler.mjs')
    shipGate(SETTINGS, true)
    const { localHealth } = await import('../mac/executor/standalone.mjs')
    const health = localHealth(SETTINGS, settings)
    if (!health.online) throw Object.assign(new Error('本机 Worker 不在线，请先启动 Bruma.app 或检查 bruma health'), { exit: 75 })
    const [pr] = need(1, 'owner/repo#PR')
    const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(pr)
    if (!match) throw new UsageError('PR 格式应为 owner/repo#编号')
    const required = ['head', 'eval-ref', 'test-id', 'kind', 'scenario', 'expect', 'failure']
    const missing = required.filter(name => !flags[name]?.trim())
    if (missing.length) throw new UsageError(`bruma dispute 缺少：${missing.map(name => '--' + name).join('、')}`)
    if (!flags['evidence-file'] && !flags.evidence) throw new UsageError('bruma dispute 需要 --evidence-file <文件> 或 --evidence <证据>')
    let evidence = flags.evidence?.trim()
    if (flags['evidence-file']) {
      try { evidence = readFileSync(absolute(flags['evidence-file']), 'utf8').trim() }
      catch (error) { throw new UsageError(`读争议证据文件失败：${error instanceof Error ? error.message : error}`) }
    }
    if (!evidence) throw new UsageError('争议证据文件是空的')
    const repo = match[1].toLowerCase(), number = Number(match[2])
    const { discoverLocal } = await import('../mac/executor/local-projects.mjs')
    const project = (await discoverLocal(settings)).projects.find(item => item.repo === repo && item.registered)
    if (!project) throw new UsageError(`${match[1]} 未登记或配置无效；先运行 bruma project list`)
    if (!project.ci && !project.cd) throw new UsageError(`${match[1]} 仅登记，未启用 CI/CD`)
    const test = { testId: flags['test-id'], kind: flags.kind, scenario: flags.scenario, expect: flags.expect, failure: flags.failure }
    const dispute = { pr: `${project.repo}#${number}`, head: flags.head, evalRef: flags['eval-ref'], test, evidence }
    const comment = '<!-- bruma:dispute -->\n' + JSON.stringify(dispute)
    const { execFile } = await import('node:child_process')
    await new Promise((resolve, reject) => execFile('gh', ['api', '--hostname', 'github.com', `repos/${project.repo}/issues/${number}/comments`, '-X', 'POST', '-f', `body=${comment}`],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => error ? reject(new UsageError(`提交 PR 争议评论失败：${(stderr || error.message).trim()}`)) : resolve(stdout)))
    const { callWorker } = await import('../mac/cli/worker-ipc.mjs')
    const result = await callWorker(health, { action: 'ship', repo: project.repo, number })
    const id = result.task?.decision?.id
    show({ ok: true, pr: `${project.repo}#${number}`, testId: test.testId, task: result.task },
      `已提交 ${project.repo}#${number} 的 ${test.testId} 争议评论并交给本机 Worker（${result.task.state}：${result.task.reason}）。${id ? `\n裁决编号：${id}；运行 bruma approve ${id} 或 bruma approve ${id} --reject（或在 Bruma.app 中处理）。` : ''}`)
    process.exit(0)
  }
  if (!['app', 'health', 'hooks', 'serve', 'project', 'worker'].includes(command) && workerMode(readExecutor()) === 'standalone') {
    if (command === 'ship') {
      const { shipGate } = await import('../mac/executor/task-scheduler.mjs')
      shipGate(SETTINGS, true)
      const settings = readExecutor()
      const { localHealth } = await import('../mac/executor/standalone.mjs')
      const health = localHealth(SETTINGS, settings)
      const { configHint, discoverLocal } = await import('../mac/executor/local-projects.mjs')
      const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(rest[0] ?? '')
      const repo = match?.[1].toLowerCase()
      const project = repo && (await discoverLocal(settings)).projects.find(item => item.repo === repo && item.registered)
      if (project && configHint(project)) throw new UsageError(configHint(project))
      if (!health.online) throw Object.assign(new Error('本机 Worker 不在线，请先启动 Bruma.app 或检查 bruma health'), { exit: 75 })
      if (rest[0] === 'publish') throw new UsageError('本机 ship 的发布目标由 Worker 从最新合入提交发现；未配置发布能力时不能执行')
      const [target] = need(1, 'owner/repo#PR')
      if (!match) throw new UsageError('本机 ship 用法：bruma ship <owner/repo#PR>')
      const { callWorker } = await import('../mac/cli/worker-ipc.mjs')
      const number = Number(match[2])
      if (!Number.isSafeInteger(number) || number <= 0) throw new UsageError('PR 编号必须是正整数')
      if (!project) throw new UsageError(`${match[1]} 未登记或配置无效；先运行 bruma project list`)
      if (!project.ci && !project.cd) throw new UsageError(`${match[1]} 仅登记，未启用 CI/CD`)
      const result = await callWorker(health, { action: 'ship', repo: project.repo, number, wait: flags.wait === true })
      const progress = result.task.state === 'running' ? '本机 Worker 正在执行' : '已交给本机 Worker 排队执行'
      show(result, flags.wait ? `${target}：${result.task.state}，${result.task.reason}` : `${target} ${progress}。运行 bruma worker cicd status 查看进度。`)
      process.exit(0)
    }
    throw new UsageError(`本机独立模式不支持 bruma ${command}，不会调用中台`)
  }
  await commands[command]()
} catch (error) {
  if (error instanceof UsageError || error instanceof ConfigError) { console.error(error.message); process.exit(2) }
  console.error(error instanceof Error ? error.message : error)
  process.exit(error?.exit ?? 1)
}
