#!/usr/bin/env node
// bruma：Mac 执行方的命令行。
import { parseArgs } from 'node:util'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve as absolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readExecutor, workerMode, projectsRoot } from '../mac/hooks/settings.mjs'

const USAGE = `Bruma 本机独立 Worker
  bruma app install [--mode standalone] [--worker <名字>] [--host <机器>] [--work-root <目录>] [--projects-root <目录>]
                                               安装或更新 Bruma.app，登录自启；运行时只换代码，不改设置
  bruma app remove                             停掉 Bruma.app、不再自启
  bruma health                                 查看本机进程、版本、心跳和扫描状态
  bruma hooks install|remove|uninstall         安装或移除本机拦截、文档提醒和推送前检查
  bruma push-check install|remove              单独安装或移除公开仓库的推送前检查
  bruma init [--description <说明>]            在当前仓库登记本机项目，不建库、不提交、不推送
  bruma project register [目录] [--description <说明>] [--integration full|ci|cd|none] [--draft] [--confirm-external-owner] [--check <阶段名或命令>] [--publish <命令>]
                                                登记项目并选择 CI/CD 能力
  bruma project unregister [目录]               注销，保留配置
  bruma project migrate [目录] --untrack [--confirm-external-owner]  备份 project.yml 并取消跟踪，保留工作区原件
  bruma project confirm [目录] [--confirm-external-owner]  用户核对配置后确认启用；register --draft 只创建待补全骨架
  bruma project list                           本机发现、登记状态和配置问题
  bruma worker cicd on|off|status              本机 CI/CD 总开关和任务状态
  bruma ship <owner/repo#PR> [--wait]          将已有 PR 交给本机 Worker；--wait 等待执行完成
  bruma retry <owner/repo#PR> [--wait]         显式重跑可恢复的 CI 失败；不改代码
  bruma backfill <owner/repo> --commit <完整合入 SHA> [--wait]  仅用户：确认补发手动合并的当前提交
  bruma pending                                查看需本机人工裁决的任务及裁决编号
  bruma approve <裁决编号|owner/repo#PR> [--reject]  批准或拒绝本机待裁决项
  bruma dispute <owner/repo#PR> --head <提交> --eval-ref <引用> --test-id <测试 ID> --kind <类型> --scenario <场景> --expect <预期> --failure <失败输出> --evidence-file <证据文件>
                                                对评估失败的测试提出争议并立即交本机 Worker 暂停等待裁决

可用 --json 输出结构化结果。退出码：0 成功，1 执行失败，2 用法有误，75 Worker 不在线。`

class UsageError extends Error {}

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
/** 发布脚本把提交号写进发布目录的 VERSION；开发目录里没有。 */
const readVersion = () => { try { return readFileSync(join(REPO, 'VERSION'), 'utf8').trim() || undefined } catch { return undefined } }

const { values: flags, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
        mode: { type: 'string' }, worker: { type: 'string' }, host: { type: 'string' },
        'work-root': { type: 'string' }, 'projects-root': { type: 'string' },
        description: { type: 'string' }, untrack: { type: 'boolean' }, 'confirm-external-owner': { type: 'boolean' }, draft: { type: 'boolean' },
        wait: { type: 'boolean' }, commit: { type: 'string' },
        integration: { type: 'string' }, check: { type: 'string' }, publish: { type: 'string' },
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

const oneLine = (text, limit = 120) => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > limit ? `${flat.slice(0, limit)}…` : flat }
function show(data, text) {
  console.log(flags.json ? JSON.stringify(data, null, 2) : text)
}

const SETTINGS = join(homedir(), '.local', 'share', 'bruma', 'executor.json')
const readText = file => { try { return readFileSync(file, 'utf8') } catch { return undefined } }
// 只识别旧安装以拒绝误启动，不解析旧服务地址。
const archived = settings => settings?.mode === 'hub' || (settings?.mode === undefined && !!settings?.hub)

/** 执行方的设置：命令行没写的沿用上次的。 */
function executorSettings(before) {
  if (flags.mode === 'hub' || (flags.mode === undefined && archived(before))) {
    throw new Error('旧中台模式已归档至 archive/hub-v1，请先 bruma app remove，再 bruma app install --mode standalone')
  }
  if (flags.mode !== undefined && flags.mode !== 'standalone') throw new UsageError('--mode 只支持 standalone')
  if (!archived(before)) workerMode(before)
  const settings = { ...before, repo: REPO, worker: flags.worker ?? before.worker ?? 'mac-1', host: flags.host ?? before.host ?? 'mac',
    workRoot: flags['work-root'] ?? before.workRoot ?? join(homedir(), 'bruma-work'),
    projectsRoot: flags['projects-root'] === undefined && before.projectsRoot != null ? before.projectsRoot : projectsRoot(flags['projects-root']),
    log: join(homedir(), '.local', 'share', 'bruma', 'executor.log') }
  settings.mode = 'standalone'
  delete settings.hub
  delete settings.tunnel
  return settings
}
/** Bruma.app（mac/app，菜单栏应用）：守着执行方进程（bin/executor.mjs）。设置在 executor.json。
 * install 头一次装好、登录自启；已经在跑的（发布时就是）只在 mac/app 变了才重建、换掉 .app，再发 SIGHUP 让执行方在进程里换代码，
 * Bruma.app 等执行方换完、手上的活都完了退出时，看到 .app 换了就自己退出，由 launchd 用新的重起。 */
async function app() {
  const [action] = need(1, 'install 或 remove')
  const { BUILD_ARGS, BUILD_ENV, APP_LABEL, agentPath, infoPlist, launchAgent, stamp, waitServiceStopped } = await import('../mac/cli/app.mjs')
  const { spawnSync } = await import('node:child_process')
  const share = join(homedir(), '.local', 'share', 'bruma')
  const agent = agentPath(homedir())
  const target = `gui/${process.getuid()}/${APP_LABEL}`
  const launchctl = (...args) => spawnSync('launchctl', args, { encoding: 'utf8' })
  if (action === 'remove') {
    launchctl('bootout', target)
    await waitServiceStopped(launchctl, target)
    rmSync(agent, { force: true })
    show({ ok: true }, '已停掉 Bruma.app、不再自启：执行方也停了，要再起就跑 bruma app install')
    return
  }
  if (action !== 'install') throw new UsageError('app 后面写 install 或 remove')
  // 设置没写的沿用上次装的；代码从这份仓库取。
  // node 沿用上次的（还在的话）：发布时执行方的 PATH 和装的时候的终端不一样，重新找会找到另一个 node，平白算成设置变了
  const written = existsSync(SETTINGS) ? readFileSync(SETTINGS, 'utf8') : undefined
  const before = JSON.parse(written ?? '{}')
  const node = before.node && existsSync(before.node) ? before.node : (process.env.PATH ?? '').split(':').map(dir => join(dir, 'node')).find(file => existsSync(file)) ?? process.execPath
  const settings = { ...executorSettings(before), node }
  const text = JSON.stringify(settings, null, 2) + '\n'
  // executor.json 可能在应用启动后被手改；SIGHUP 只换代码，不重读设置。
  const state = launchctl('print', target)
  const appPid = result => /^\s*pid = (\d+)/m.exec(result.stdout)?.[1]
  const pid = appPid(state)
  const switching = archived(before)
  // launchctl print 只有 113 明确表示服务未登记。
  if (state.status !== 113 && state.status !== 0) throw new Error('无法确认旧 Bruma.app 已停下，未改安装')
  const bundle = join(homedir(), 'Applications', 'Bruma.app'), staging = `${bundle}.new`
  const installed = readText(join(bundle, 'Contents', 'Resources', 'stamp'))
  if (pid) {
    let running
    try { running = JSON.parse(readFileSync(join(share, 'app-mode.json'), 'utf8')) }
    catch {}
    if (running?.pid !== Number(pid) || running.mode !== 'standalone') {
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
  const module = pathToFileURL(join(REPO, 'mac/executor/standalone.mjs')).href
  const loads = spawnSync(node, ['--input-type=module', '-e', `await import(${JSON.stringify(module)})`], { encoding: 'utf8' })
  if (loads.status !== 0) { console.error(`执行方的代码加载不起来，什么都没换：\n${loads.stderr.trim()}`); process.exit(1) }
  // 只更新已安装的入口，不挂新 Hook，也不查询公开仓库。
  await configureHooks('refresh', share)
  // 3. 换上
  if (rebuild) { rmSync(bundle, { recursive: true, force: true }); renameSync(staging, bundle) }
  mkdirSync(share, { recursive: true })
  if (text !== written) {
    writeFileSync(`${SETTINGS}.new`, text, { mode: 0o600 })
    renameSync(`${SETTINGS}.new`, SETTINGS)
  }
  mkdirSync(dirname(agent), { recursive: true })
  writeFileSync(agent, launchAgent({ program: join(bundle, 'Contents', 'MacOS', 'Bruma'), log: join(share, 'app.log') }))
  const { localHealth } = await import('../mac/executor/standalone.mjs')
  const previous = localHealth(SETTINGS, settings)
  const started = state.status !== 0 ? launchctl('bootstrap', `gui/${process.getuid()}`, agent)
    : pid ? (process.kill(Number(pid), 'SIGHUP'), { status: 0 }) : launchctl('kickstart', target)
  if (started.status !== 0) { console.error(`launchd 没起 Bruma.app：${started.stderr.trim()}`); process.exit(1) }
  // 同版本重装也要看到新加载批次，不能拿旧心跳冒充这次成功。
  const version = readVersion()
  const ready = () => {
    const health = localHealth(SETTINGS, settings)
    const parent = appPid(launchctl('print', target))
    return health.online && health.parent === Number(parent) && health.version === (version ?? null) && health.generation !== previous.generation
  }
  for (let i = 0; i < 60; i++) {
    if (ready()) {
      const done = !pid ? 'Bruma.app 已起来、登录自启' : rebuild ? '执行方在进程里换上了这份代码；Bruma.app 换了新构建的版本（自检过），执行方手上空了它自己重起' : '执行方在进程里换上了这份代码'
      show({ settings, app: bundle, rebuilt: rebuild }, `${done}：${settings.worker}@${settings.host} 本机独立，任务发现已启动\n设置：${SETTINGS}，日志：${settings.log}、${join(share, 'app.log')}`)
      return
    }
    await new Promise(resolve => setTimeout(resolve, 1_000))
  }
  console.error(`60 秒内没等到 ${settings.worker}@${settings.host} 以这份代码${version ? `（${version.slice(0, 7)}）` : ''}在本机启动：看 ${join(share, 'app.log')} 和 ${settings.log}`)
  process.exit(1)
}

const HOOK_FILES = ['settings.mjs', 'guard.mjs', 'docs-check.mjs', 'private-words.mjs']
const OBSOLETE_HOOKS = ['sync.mjs', 'handoff.mjs']

function refreshHooks(share, existingOnly) {
  for (const name of HOOK_FILES) {
    if (existingOnly && !existsSync(join(share, name)) && !(name === 'settings.mjs' &&
      ['guard.mjs', 'docs-check.mjs'].some(entry => existsSync(join(share, entry))))) continue
    const target = join(share, name)
    copyFileSync(join(REPO, 'mac', 'hooks', name), `${target}.new`)
    renameSync(`${target}.new`, target)
  }
}

const hookFiles = () => [
  { agent: 'Claude Code', file: join(homedir(), '.claude', 'settings.json'), docs: true },
  { agent: 'Codex', file: join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'hooks.json') },
  { agent: 'Alma', file: join(homedir(), '.config', 'alma', 'hooks.json'), detach: true },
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
// 更新应用只清理已停用的注册项。先摘下旧条目，再删脚本，避免留下指向空文件的 Hook。
async function configureHooks(action, share) {
  const { DOCS_CHECK_PATH, GUARD_PATH, withDocsCheck, withPreToolUse, withoutAlma, withoutDocsCheck, withoutPreToolUse, withoutSync } = await import('../mac/hooks/hooks.mjs')
  const guard = join(homedir(), GUARD_PATH), docs = join(homedir(), DOCS_CHECK_PATH)
  const install = action === 'install', refresh = action === 'refresh'
  const done = []
  if (install) mkdirSync(share, { recursive: true })
  if (install || refresh) refreshHooks(share, refresh)
  for (const { agent, file, docs: checked, detach } of hookFiles()) {
    if (!existsSync(file) && (!install || detach)) continue
    if (!existsSync(dirname(file))) { done.push(`${agent}：没装，跳过`); continue }
    const text = existsSync(file) ? readFileSync(file, 'utf8') : undefined
    let config
    try { config = text?.trim() ? JSON.parse(text) : {} } catch { throw new Error(`${file} 不是合法的 JSON，没有改动它；先修好再装`) }
    if ((refresh || detach) && !JSON.stringify(config).includes('bruma/')) continue
    let next = withoutSync(config)
    if (detach) next = withoutAlma(next)
    else if (!refresh) {
      next = install ? withPreToolUse(next, `"${nodePath()}" "${guard}"`) : withoutPreToolUse(next)
      if (checked) next = install ? withDocsCheck(next, `"${nodePath()}" "${docs}"`) : withoutDocsCheck(next)
    }
    if (JSON.stringify(config) === JSON.stringify(next)) continue
    if (text !== undefined) writeFileSync(`${file}.bruma-bak`, text)
    writeFileSync(file, JSON.stringify(next, null, 2) + '\n')
    done.push(`${agent}：${install && !detach ? '已安装' : '已清理'}（${file}）`)
  }
  for (const name of OBSOLETE_HOOKS) rmSync(join(share, name), { force: true })
  return done
}

async function hooks() {
  const [requested] = need(1, 'install 或 remove')
  const action = requested === 'uninstall' ? 'remove' : requested
  if (action !== 'install' && action !== 'remove') throw new UsageError('hooks 后面写 install、remove 或 uninstall')
  const share = dirname(SETTINGS)
  const done = await configureHooks(action, share)
  if (action === 'install') {
    const { ensureIgnored } = await import('../mac/cli/worker.mjs')
    done.push(...await ensureIgnored(['.worktrees/', '.bruma/']))
    done.push('Codex 的 hook 要信任一次才生效：打开 codex，输入 /hooks，信任 bruma 那几条。')
  }
  done.push(...await pushChecks(action, join(share, 'private-words.mjs')))
  if (action === 'remove') for (const name of HOOK_FILES) rmSync(join(share, name), { force: true })
  show({ ok: true, done }, done.join('\n'))
}

async function pushCheck() {
  const [action] = need(1, 'install 或 remove')
  if (!['install', 'remove'].includes(action)) throw new UsageError('push-check 后面写 install 或 remove')
  const script = join(dirname(SETTINGS), 'private-words.mjs')
  if (action === 'install') {
    mkdirSync(dirname(script), { recursive: true })
    copyFileSync(join(REPO, 'mac/hooks/private-words.mjs'), script)
  }
  const done = await pushChecks(action, script)
  show({ done }, done.join('\n'))
}

async function localCommand(settings) {
  const { changeProject, confirmProject, setWorkerEnabled } = await import('../mac/cli/worker.mjs')
  const { cicd, discoverLocal } = await import('../mac/executor/local-projects.mjs')
  const { localHealth } = await import('../mac/executor/standalone.mjs')
  const [action, arg] = command === 'init' ? ['register'] : rest
  const allowed = ['json']
  if (command === 'init') {
    if (rest.length) throw new UsageError('用法：bruma init [--description <说明>]')
    allowed.push('description')
  }
  if (command === 'project' && action === 'register') allowed.push('description')
  if (command === 'project' && action === 'register') allowed.push('integration', 'check', 'publish', 'draft')
  if (command === 'project' && action === 'migrate') allowed.push('untrack')
  if (command === 'project' && ['register', 'confirm', 'migrate'].includes(action)) allowed.push('confirm-external-owner')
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
      if (task.state === 'verify' && task.backfill) progress.push(`仅用户确认补发：bruma backfill ${task.repo} --commit ${task.merge}`)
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

async function workerCommand() {
  const settings = readExecutor()
  if (archived(settings)) throw new UsageError('旧中台模式已归档至 archive/hub-v1，请切换到本机独立模式（standalone）')
  if (settings?.mode !== 'standalone') throw new UsageError(`bruma ${command} 只用于本机独立模式，请先 bruma app install`)
  if (['project', 'worker', 'init'].includes(command)) return localCommand(settings)
  if (command === 'backfill') {
    if (rest.length !== 1 || !/^[\w.-]+\/[\w.-]+$/.test(rest[0]) || !/^[a-f0-9]{40}$/i.test(flags.commit ?? '') ||
        Object.keys(flags).some(key => !['commit', 'wait', 'json'].includes(key))) {
      throw new UsageError('用法：bruma backfill <owner/repo> --commit <完整合入 SHA> [--wait] [--json]')
    }
  } else if (flags.commit !== undefined) throw new UsageError('--commit 仅用于 bruma backfill')
  if (['approve', 'dispute', 'ship', 'retry', 'backfill'].includes(command)) {
    const { shipGate } = await import('../mac/executor/task-scheduler.mjs')
    shipGate(SETTINGS, true)
  }
  const { localHealth } = await import('../mac/executor/standalone.mjs')
  const health = localHealth(SETTINGS, settings)
  if (command === 'health') {
    console.log(JSON.stringify(health))
    if (!health.online) process.exitCode = 1
    return
  }
  if (command === 'pending') {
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
  }
  if (command === 'retry' || command === 'ship') {
    const { configHint, discoverLocal } = await import('../mac/executor/local-projects.mjs')
    const match = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(rest[0] ?? '')
    const repo = match?.[1].toLowerCase()
    const project = repo && (await discoverLocal(settings)).projects.find(item => item.repo === repo && item.registered)
    if (project && configHint(project)) throw new UsageError(configHint(project))
    if (!health.online) throw Object.assign(new Error('本机 Worker 不在线，请先启动 Bruma.app 或检查 bruma health'), { exit: 75 })
    if (command === 'ship' && rest[0] === 'publish') throw new UsageError('本机 ship 的发布目标由 Worker 从最新合入提交发现；未配置发布能力时不能执行')
    const [target] = need(1, 'owner/repo#PR')
    if (!match) throw new UsageError(`本机 ${command} 用法：bruma ${command} <owner/repo#PR>`)
    const { callWorker } = await import('../mac/cli/worker-ipc.mjs')
    const number = Number(match[2])
    if (!Number.isSafeInteger(number) || number <= 0) throw new UsageError('PR 编号必须是正整数')
    if (!project) throw new UsageError(`${match[1]} 未登记或配置无效；先运行 bruma project list`)
    if (!project.ci && !project.cd) throw new UsageError(`${match[1]} 仅登记，未启用 CI/CD`)
    const result = await callWorker(health, { action: command, repo: project.repo, number, wait: flags.wait === true })
    const progress = result.task.state === 'running' ? '本机 Worker 正在执行' : '已交给本机 Worker 排队执行'
    show(result, flags.wait ? `${target}：${result.task.state}，${result.task.reason}` : `${target} ${progress}。运行 bruma worker cicd status 查看进度。`)
    return
  }
  if (!health.online) throw Object.assign(new Error('本机 Worker 不在线，请先启动 Bruma.app 或检查 bruma health'), { exit: 75 })
  if (command === 'backfill') {
    const repo = rest[0].toLowerCase(), merge = flags.commit.toLowerCase()
    const task = health.tasks?.find(t => t.repo === repo && t.kind === 'publish' && t.merge === merge && t.state === 'verify' && t.backfill)
    if (!task) throw new UsageError('没有对应的可补发任务，请查看 bruma worker cicd status')
    const { callWorker } = await import('../mac/cli/worker-ipc.mjs')
    const result = await callWorker(health, { action: command, repo, key: task.key, binding: task.backfill, wait: !!flags.wait })
    show(result, `${repo}@${merge}：${flags.wait ? `${result.task.state}，${result.task.reason}` : '已确认补发，运行 bruma worker cicd status 查看进度。'}`)
    if (flags.wait && result.task.state !== 'success') process.exitCode = 1
    return
  }
  if (command === 'approve') {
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
  }
  if (command === 'dispute') {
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
  }
}

const commands = {
  app, hooks, 'push-check': pushCheck,
  health: workerCommand, init: workerCommand, project: workerCommand, worker: workerCommand,
  ship: workerCommand, retry: workerCommand, backfill: workerCommand, pending: workerCommand, approve: workerCommand, dispute: workerCommand,
}

if (flags.help || !command) {
  console.log(USAGE)
  process.exit(command || flags.help ? 0 : 2)
}
if (!Object.hasOwn(commands, command)) {
  console.error(`没有 ${command} 这个命令\n\n${USAGE}`)
  process.exit(2)
}
try {
  await commands[command]()
} catch (error) {
  if (error instanceof UsageError) { console.error(error.message); process.exit(2) }
  console.error(error instanceof Error ? error.message : error)
  process.exit(error?.exit ?? 1)
}
