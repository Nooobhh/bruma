#!/usr/bin/env node
// 执行方的常驻进程：Mac 菜单栏应用 Bruma.app 起它、守着它，退出了再起。
// 读 --settings 给的设置（bruma app install 写的 executor.json），从设置里的发布目录加载执行方并启动。
// SIGHUP（发布时发）：在这个进程里换上发布目录里现在的代码。旧执行方停下、不再领新活，手上的交付、无头会话接着跑完（新旧共用 sharedInFlight）；
//   新代码加载、建、启动哪一步失败，都接着用原来的。换上了之后手上空了就退出，由 Bruma.app 起一个干净的进程：每换一次，旧代码的模块都留在内存里。
// SIGTERM、SIGINT：停下退出。
import { randomUUID } from 'node:crypto'
import { workerMode } from '../mac/hooks/settings.mjs'
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { settings: { type: 'string' } } })
if (!values.settings) { console.error('用法：executor.mjs --settings <设置文件>'); process.exit(2) }
// 应用把同一次启动的设置和模型密钥经标准输入传给执行方。密钥只给模型调用，不写进 process.env。
const launch = process.env.BRUMA_APP_INPUT === '1' ? JSON.parse(readFileSync(0, 'utf8')) : undefined
delete process.env.BRUMA_APP_INPUT
const settings = launch?.settings ?? JSON.parse(readFileSync(values.settings, 'utf8'))
const modelEnv = { ...(launch?.keys ?? process.env) }
const mode = workerMode(settings)
// 独立模式每次评估才叠加文件设置；清空地址后不能回退到启动时的旧地址。
if (mode === 'hub') {
  if (settings.modelBaseURL) modelEnv.JEV_BASE_URL = settings.modelBaseURL
  if (settings.criticModel) modelEnv.CRITIC_MODEL = settings.criticModel
  if (settings.criticFallback) modelEnv.CRITIC_FALLBACK = settings.criticFallback
}
if (!mode || (process.env.BRUMA_APP_MODE && process.env.BRUMA_APP_MODE !== mode)) throw new Error('执行方模式缺失或与 Bruma.app 不一致，请停下应用再切换')
const instance = randomUUID()
let queues
mkdirSync(dirname(settings.log), { recursive: true })
const log = line => { appendFileSync(settings.log, `${new Date().toISOString()} ${line}\n`) }
const short = version => version ? `（${version.slice(0, 7)}）` : ''
/** 停一个执行方：它会等手上排着的事做完，最多等 5 秒，手上的活接着跑。 */
const halt = stop => Promise.race([stop(), new Promise(resolve => setTimeout(resolve, 5_000))])

// Node 按地址缓存模块，原地导入的话改了的依赖文件不会重读：每次加载把 mac、shared 复制到发布目录下一个新目录再导入（放那里找得到 node_modules）。
// 旧的复制只在进程起来时清：换代码时旧执行方还在用它那份。发布时 rsync 不碰这个目录（deploy-local.sh 的 excludes）。
const runtime = join(settings.repo, '.runtime')
rmSync(runtime, { recursive: true, force: true })

/** 加载发布目录里现在的代码，建好执行方、还没启动；加载不起来就抛出。 */
async function prepare() {
  const snapshot = join(runtime, String(Date.now()))
  for (const dir of ['mac', 'shared']) cpSync(join(settings.repo, dir), join(snapshot, dir), { recursive: true })
  const load = file => import(pathToFileURL(join(snapshot, file)).href)
  const version = (() => { try { return readFileSync(join(settings.repo, 'VERSION'), 'utf8').trim() || undefined } catch { return undefined } })()
  if (mode === 'standalone') {
    const { standalone } = await load('mac/executor/standalone.mjs')
    const executor = standalone(values.settings, settings, version, instance, { shared: queues, modelEnv })
    queues ??= executor.shared
    return { executor, version, idle: () => queues.active.size === 0 && (queues.lookups?.size ?? 0) === 0 }
  }
  const { Executor, sharedInFlight } = await load('mac/executor/mac.ts')
  // 审查意见的批评经模型网关调另一个模型；接入信息读不到就不批评，照旧交付。
  let critic
  try {
    const { loadJevConfig } = await load('shared/jev-config.ts')
    const { modelCritic } = await load('mac/executor/critic.ts')
    const { baseUrl, apiKey } = loadJevConfig(modelEnv)
    critic = modelCritic({ baseUrl, apiKey, model: modelEnv.CRITIC_MODEL, fallback: modelEnv.CRITIC_FALLBACK })
  } catch (error) { log(`审查意见不经批评：${error?.message ?? error}`) }
  let judge
  if (Array.isArray(settings.evaluate) && settings.evaluate.length) {
    try {
      const { evaluationModel, modelJudge } = await load('mac/executor/judge.ts')
      judge = modelJudge(evaluationModel(settings, modelEnv))
    } catch (error) { log(`评估模型未配置：${error?.message ?? error}`) }
  }
  const inFlight = sharedInFlight()
  const executor = new Executor({ ...settings, log, inFlight, ...(version ? { version } : {}), ...(critic ? { critic } : {}), ...(judge ? { judge } : {}) })
  // lanes 是各仓库交付队伍的链尾，跑完也留着，不能拿它判断是否空闲。
  return { executor, version, idle: () => !inFlight.runs.size && !inFlight.held.size && !inFlight.delivering.size }
}

let current = await prepare()
let stop = current.executor.start()
log(`执行方已启动：${settings.worker}@${settings.host}，${mode === 'standalone' ? '本机独立' : `中台 ${settings.hub}`}，代码 ${settings.repo}${short(current.version)}`)

let swapping = false, swapped = false, leaving = false
process.on('SIGHUP', async () => {
  if (swapping || leaving) return
  swapping = true
  // 只在新代码真跑起来之后才算换上：哪一步失败，都回到原来那份接着在线；也不为上一次“换过”退出去，Bruma.app 重起会加载这份起不来的代码。
  try {
    const next = await prepare()
    if (leaving) return
    await halt(stop)
    if (leaving) return
    try { stop = next.executor.start() } catch (error) { stop = current.executor.start(); throw error }
    current = next; swapped = true
    log(`换上新代码${short(next.version)}：旧执行方手上的活接着跑完，手上都空了这个进程退出、由 Bruma.app 重起`)
  } catch (error) {
    swapped = false
    log(`新代码起不来，接着用原来的${short(current.version)}：${error?.stack ?? error}`)
  } finally { swapping = false }
})

const leave = why => {
  if (leaving) return
  leaving = true
  log(why)
  void halt(stop).then(() => process.exit(0))
}
setInterval(() => {
  if (!swapped || swapping) return
  if (current.idle()) leave('换过代码、手上的活都完了，退出由 Bruma.app 重起')
}, settings.idleCheckMs ?? 10_000)
process.on('SIGTERM', () => { leave('收到 SIGTERM，停下退出') })
process.on('SIGINT', () => { leave('收到 SIGINT，停下退出') })
