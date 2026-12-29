import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { gateOf, handoffDir, notePush } from '../../mac/hooks/handoff.mjs'
import { approvedConfigsFile, approveProjectConfig, clearApprovedConfig, readApprovedConfig } from '../../mac/executor/config-approval.mjs'
import { admission, configHint, localConfig, projectPathFile } from '../../mac/executor/local-projects.mjs'
import { composeLocalProjectFile, parseProjectFile } from '../../mac/executor/project.ts'
import { file as ciFile, item as ciItem } from './ci-fixture.mjs'
import { workerMode } from '../../mac/hooks/settings.mjs'
import { callWorker as callWorkerIPC } from '../../mac/cli/worker-ipc.mjs'
import { standalone } from '../../mac/executor/standalone.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
function resolveNodeModules(from) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules')
    if (existsSync(join(candidate, 'yaml'))) return candidate
    if (dirname(dir) === dir) throw new Error(`找不到含 yaml 的 node_modules（起自 ${from}）`)
  }
}
const nodeModules = resolveNodeModules(root)
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
async function until(check) {
  for (let i = 0; i < 160; i++) { if (check()) return; await wait(50) }
  assert.fail(`等不到：${check}`)
}

function setup(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'worker-home-')))
  const release = join(home, 'release'), share = join(home, '.local/share/bruma'), bin = join(home, 'bin')
  const settings = join(share, 'executor.json'), health = join(share, 'worker-health.json')
  const calls = join(home, 'calls'), preload = join(home, 'trap.cjs')
  mkdirSync(share, { recursive: true }); mkdirSync(bin)
  for (const dir of ['bin', 'mac', 'shared', 'server', 'package.json']) cpSync(join(root, dir), join(release, dir), { recursive: true })
  symlinkSync(nodeModules, join(release, 'node_modules'))
  writeFileSync(join(release, 'VERSION'), 'v1')
  // 不只断网：任何地址的 fetch、底层连接、意外启动的命令都留下记录。
  writeFileSync(preload, `const fail = what => { require('node:fs').appendFileSync(process.env.CALLS, what + '\\n'); throw Error(what) }
    global.fetch = async url => fail('fetch ' + url)
    const proto = require('node:net').Socket.prototype, connect = proto.connect
    proto.connect = function (...args) {
      const endpoint = (Array.isArray(args[0]) ? args[0][0] : args[0])?.path
      const file = process.env.HOME + '/.local/share/bruma/worker-health.json'
      if (!endpoint || !require('node:fs').existsSync(file)) return fail('connect')
      const state = JSON.parse(require('node:fs').readFileSync(file, 'utf8'))
      if (endpoint !== '/tmp/bruma-' + state.generation + '/worker.sock') return fail('connect')
      return connect.apply(this, args)
    }
    const cp = require('node:child_process')
    const execFile = cp.execFile
    cp.execFile = (cmd, ...args) => {
      if (cmd === 'gh') {
        const visibility = args[0].join(' ') === 'api repos/example/demo --jq .visibility'
        const access = args[0].slice(0, 3).join(' ') === 'api --hostname github.com' && args[0][4] === '--jq'
        const path = process.env.HOME + (access ? '/bin/access' : visibility ? '/bin/gh' : '/bin/read-github')
        if (!require('node:fs').existsSync(path)) return fail('unexpected gh')
        cmd = path
      }
      return execFile(cmd, ...args)
    }
    cp.execFile[require('node:util').promisify.custom] = (...args) => {
      let child
      const done = new Promise((resolve, reject) => {
        child = cp.execFile(...args, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }))
      })
      return Object.assign(done, { child })
    }
    const spawn = cp.spawn
    cp.spawn = (cmd, args, ...rest) => args.includes('--flush') ? fail('spawn flush') : spawn(cmd, args, ...rest)
    require('node:module').syncBuiltinESMExports()`)
  const fake = (name, script) => writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  for (const name of ['ssh', 'alma', 'gh', 'hc', 'codex', 'claude']) fake(name, `printf '${name}\\n' >> "$CALLS"; exit 1`)
  fake('access', `printf '%s\\n' "$*" >> "$HOME/access.log"
    case "$4" in
      user) printf Example ;;
      repos/other/*) printf '{"owner":"other","admin":true}' ;;
      repos/example/readonly) printf '{"owner":"example","push":false,"admin":false}' ;;
      repos/example/broken) exit 1 ;;
      repos/example/*) printf '{"owner":"example","push":true}' ;;
      *) exit 1 ;;
    esac`)
  fake('go', `while [ "$1" != -o ]; do shift; done; printf '#!/bin/sh\\nexit 0\\n' > "$2"; chmod +x "$2"`)
  fake('codesign', 'exit 0')
  fake('launchctl', `case "$1" in
    print) test -f "$HOME/loaded" || exit 113; printf 'pid = ${process.pid}\\n';;
    bootstrap) touch "$HOME/loaded";;
    bootout) rm -f "$HOME/loaded";;
    *) exit 2;; esac`)
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    PATH: `${bin}:/usr/bin:/bin`, NODE_OPTIONS: `--require="${preload}"`, CALLS: calls,
    HTTPS_PROXY: 'http://proxy.invalid', BRUMA_URL: 'http://hub.invalid', ALMA_API_URL: 'http://alma.invalid', HC_TERMINAL_ID: 'test' }
  const cli = join(release, 'bin/bruma.mjs'), entry = join(release, 'bin/executor.mjs')
  const run = (args, input = {}, extra = {}, cwd = home) => spawnSync(process.execPath, args, { cwd, env: { ...env, ...extra }, input: JSON.stringify(input), encoding: 'utf8', timeout: 12000 })
  const children = []
  const start = args => {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'ignore', 'pipe'] })
    children.push(child)
    let errors = ''
    child.stderr.on('data', data => { errors += data })
    child.done = once(child, 'exit').then(([code]) => ({ code, errors }))
    return child
  }
  t.after(async () => {
    for (const child of children) { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await child.done }
    rmSync(home, { recursive: true, force: true })
  })
  const quiet = () => assert.equal(existsSync(calls) ? readFileSync(calls, 'utf8') : '', '')
  return { home, release, share, calls, settings, health, cli, entry, run, start, quiet, env }
}

test('旧配置不靠缺地址猜模式，缺失、未知均拒绝', () => {
  assert.equal(workerMode({ hub: 'http://hub' }), 'hub')
  assert.equal(workerMode({ owners: [] }), undefined)
  for (const value of [{ repo: '/r' }, { mode: 'hub' }, { mode: 'other', hub: 'http://hub' }]) assert.throws(() => workerMode(value))
})

test('独立安装、重载、重启和退出：不加载中台执行方、无通道请求，安装须认对版本和进程', { timeout: 25000 }, async t => {
  const { home, release, settings, health, cli, entry, run, start, quiet } = setup(t)
  const version = join(release, 'VERSION')
  writeFileSync(join(release, 'mac/executor/mac.ts'), `throw Error('不能加载旧执行方')`)
  const installing = start([cli, 'app', 'install'])
  await until(() => existsSync(join(home, 'loaded')))
  const config = read(settings)
  for (const file of ['guard.mjs', 'sync.mjs', 'settings.mjs', 'handoff.mjs']) assert.ok(!existsSync(join(home, '.local/share/bruma', file)), `未装 hook 不创建 ${file}`)
  assert.equal(config.mode, 'standalone'); assert.equal(config.hub, undefined); assert.equal(config.tunnel, undefined)
  assert.equal(run([cli, 'app', 'install', '--mode', 'hub']).status, 1)
  assert.deepEqual(read(settings), config)
  assert.equal(run([cli, 'app', 'install', '--tunnel', 'test']).status, 2)
  const status = () => {
    const result = run([cli, 'health'])
    const data = JSON.parse(result.stdout)
    assert.equal(result.status, data.online ? 0 : 1, result.stderr)
    return data
  }
  assert.equal(status().online, false)
  const args = [entry, '--settings', settings]
  writeFileSync(version, 'old')
  const child = start(args)
  await until(() => existsSync(health))
  const first = status()
  assert.equal(first.pid, child.pid); assert.equal(first.parent, process.pid); assert.equal(first.version, 'old')
  assert.equal(first.scan.status, 'ready'); assert.equal(first.scan.registered, 0)
  assert.deepEqual(first.cicd, { enabled: true, runnable: true, cdRunnable: true, reason: '按项目配置运行 CI/CD' })
  await until(() => read(health).heartbeat > first.heartbeat)
  assert.equal(installing.exitCode, null, '错误版本不算装好')
  // 修改文件不能把 SIGHUP 变成切换模式；新进程仍受应用启动模式约束。
  save(settings, { ...config, mode: 'hub', hub: 'http://hub.invalid' })
  assert.match(run(args, {}, { BRUMA_APP_MODE: 'standalone' }).stderr, /模式缺失或与 Bruma.app 不一致/)
  writeFileSync(version, 'v1'); child.kill('SIGHUP')
  await until(() => existsSync(health) && read(health).version === 'v1')
  const next = read(health)
  assert.equal(next.instance, first.instance); assert.notEqual(next.generation, first.generation)
  save(settings, config)
  const result = await installing.done
  assert.equal(result.code, 0, result.errors)
  for (const name of ['listen', 'claim', 'init', 'resume']) assert.match(run([cli, name]).stderr, /本机独立模式不支持/)
  assert.match(run([cli, 'dispute']).stderr, /dispute 还需要：owner\/repo#PR/)
  assert.deepEqual(JSON.parse(run([cli, 'pending', '--json']).stdout).pending, [])
  assert.equal((await child.done).code, 0)
  assert.equal(existsSync(health), false); assert.equal(status().online, false)
  save(health, { ...next, heartbeat: Date.now() }); assert.equal(status().online, false, '进程已退出')
  save(health, { ...next, pid: process.pid, heartbeat: Date.now() - 60000 }); assert.equal(status().online, false, '旧心跳')
  const again = start(args)
  await until(() => read(health).pid === again.pid)
  const current = status()
  assert.equal(current.online, true); assert.notEqual(current.instance, first.instance)
  const source = join(release, 'mac/executor/standalone.mjs')
  writeFileSync(source, 'export function standalone() { return { start() { throw Error("bad") } } }')
  again.kill('SIGHUP')
  await until(() => readFileSync(config.log, 'utf8').includes('新代码起不来'))
  assert.equal(read(health).generation, current.generation, '启动失败后仍是原来的批次')
  again.kill('SIGTERM'); assert.equal((await again.done).code, 0); assert.equal(existsSync(health), false)
  assert.equal(run([cli, 'app', 'remove']).status, 0)
  save(settings, { ...config, mode: 'hub' }); assert.notEqual(run(args).status, 0)
  quiet()
})

test('旧常驻入口：SIGHUP 不重读模式，仍向原来的假通道订阅', { timeout: 12000 }, async t => {
  const { settings, home, release, entry, calls, health, start } = setup(t)
  const config = { repo: release, log: join(home, 'log'), worker: 'w', host: 'test', workRoot: home, hub: 'http://old.invalid', retryMs: 50 }
  save(settings, config)
  const child = start([entry, '--settings', settings])
  const subscribed = version => existsSync(calls) && readFileSync(calls, 'utf8').includes(`fetch http://old.invalid/events?worker=w&host=test&version=${version}`)
  await until(() => subscribed('v1'))
  save(settings, { ...config, mode: 'standalone' })
  writeFileSync(join(release, 'VERSION'), 'v2'); child.kill('SIGHUP')
  await until(() => subscribed('v2'))
  assert.ok(!existsSync(health))
  child.kill('SIGTERM'); assert.equal((await child.done).code, 0)
})

test('安装副本：本机交接保留，无 Alma 和等待进程，事件、手工 flush 均不上传也不动旧记录', t => {
  const { home, share, calls, settings, cli, run, quiet } = setup(t)
  const spool = join(share, 'sync-spool'), cwd = join(home, 'Project/demo')
  for (const dir of ['.claude', '.codex', '.config/alma', cwd, spool]) mkdirSync(dir.startsWith('/') ? dir : join(home, dir), { recursive: true })
  for (const args of [['init', '-q', '-b', 'test'], ['remote', 'add', 'origin', 'https://github.com/example/demo.git']]) {
    assert.equal(spawnSync('git', args, { cwd, env: { HOME: home, PATH: '/usr/bin:/bin' } }).status, 0)
  }
  save(settings, { mode: 'standalone' })
  const hooks = run([cli, 'hooks', 'install'])
  assert.equal(hooks.status, 0, hooks.stderr)
  // 安装公开仓库的推送保护仍查询可见性，与同步无关。这里只允许这一条假命令。
  assert.match(hooks.stdout, /查不到 example\/demo 在 GitHub 上公不公开/)
  assert.equal(readFileSync(join(home, '.config/git/ignore'), 'utf8'), '.worktrees/\n.bruma/\n')
  assert.equal(readFileSync(calls, 'utf8'), 'gh\n')
  rmSync(calls)
  assert.equal(existsSync(join(home, '.config/alma/hooks.json')), false)
  assert.equal(read(join(home, '.claude/settings.json')).hooks.Stop[0].hooks.length, 1)
  const oldAlma = join(home, '.config/alma/hooks.json')
  const custom = { hooks: [{ command: 'custom' }] }
  save(oldAlma, { hooks: { 'tool.willExecute': [custom, { hooks: [{ command: 'node bruma/guard.mjs' }] }] } })
  assert.equal(run([cli, 'hooks', 'install']).status, 0)
  assert.deepEqual(read(oldAlma).hooks['tool.willExecute'], [custom])
  assert.equal(readFileSync(calls, 'utf8'), 'gh\n'); rmSync(calls)
  const sync = join(share, 'sync.mjs'), dir = handoffDir(home)
  const input = { session_id: 's', cwd, hook_event_name: 'Stop', last_assistant_message: 'test' }
  notePush({ repo: 'example/demo', branch: 'test', agent: 'claude', session: 's', at: new Date().toISOString() }, dir)
  save(join(spool, 'old.json'), { id: 'old' })
  for (const args of [['claude'], ['codex'], ['claude', '--wait'], ['--flush']]) {
    const result = run([sync, ...args], input)
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout, '')
  }
  assert.ok(gateOf('test', dir)?.stoppedAt)
  assert.deepEqual(readdirSync(spool), ['old.json']); assert.deepEqual(read(join(spool, 'old.json')), { id: 'old' })
  assert.ok(!existsSync(join(share, 'sync-state.json')))
  const alma = { hook: 'tool.willExecute', input: { tool: 'Bash', context: { threadId: 'test' }, args: { command: 'npm test' } } }
  run([join(share, 'guard.mjs')], alma)
  quiet()
  // 正对照：同一入口、同一旧记录和网络探针，旧模式确实能抓到两个请求。
  save(settings, { hub: 'http://hub.invalid' })
  run([sync, '--flush']); run([join(share, 'guard.mjs')], alma)
  const seen = readFileSync(calls, 'utf8')
  assert.match(seen, /fetch http:\/\/hub.invalid\/sync/); assert.match(seen, /fetch http:\/\/alma.invalid/)
})

// 只模拟本次安装对假菜单进程发的信号。放行同名、同版本的假中台，错误探活也会留下证据。
function runningApp(t) {
  const ctx = setup(t)
  const { home, release, share, settings, health, calls } = ctx
  const config = { mode: 'standalone', repo: release, worker: 'mac-1', host: 'mac', workRoot: join(home, 'bruma-work'),
    projectsRoot: join(home, 'Project'), log: join(share, 'executor.log'), node: process.execPath }
  save(settings, config)
  writeFileSync(join(home, 'loaded'), '')
  save(join(share, 'app-mode.json'), { pid: process.pid, mode: 'standalone' })
  const beat = { ...config, pid: process.pid, parent: process.pid, instance: 'one', generation: 'before', version: 'v1',
    heartbeat: Date.now(), scan: { status: 'ready' }, cicd: { runnable: false } }
  save(health, beat)
  appendFileSync(join(home, 'trap.cjs'), `
    const fs = require('node:fs'), kill = process.kill
    process.kill = (pid, signal) => {
      if (signal !== 'SIGHUP') return kill(pid, signal)
      fs.appendFileSync(process.env.CALLS, 'HUP\\n')
      const file = ${JSON.stringify(health)}
      if (!fs.existsSync(file)) return true
      const state = JSON.parse(fs.readFileSync(file))
      fs.writeFileSync(file, JSON.stringify({...state, heartbeat: Date.now()}))
      return true
    }
    global.fetch = async url => {
      fs.appendFileSync(process.env.CALLS, 'fetch ' + url + '\\n')
      return { json: async () => ({ executors: [{ worker: 'mac-1', host: 'mac', version: 'v1' }] }) }
    }`)
  return { ...ctx, config, beat, events: () => existsSync(calls) ? readFileSync(calls, 'utf8') : '' }
}

test('安装复核：磁盘改成 hub 不能覆盖正在运行的独立模式，同名同版的中台不得探活', t => {
  const { config, settings, cli, run, events } = runningApp(t)
  save(settings, { ...config, mode: 'hub', hub: 'http://hub.invalid' })
  const result = run([cli, 'app', 'install'])
  assert.equal(events(), '', `退出码 ${result.status}：${result.stdout}`)
  assert.equal(result.status, 1); assert.match(result.stderr, /app remove/)
})

test('安装复核：仅有旧进程的模式记录或没有记录时，不向当前进程发 HUP', t => {
  const { share, cli, run, events, settings, config } = runningApp(t)
  const file = join(share, 'app-mode.json')
  save(settings, { ...config, mode: 'hub', hub: 'http://hub.invalid' })
  save(file, { pid: process.pid + 1, mode: 'hub' })
  for (const missing of [false, true]) {
    if (missing) rmSync(file)
    const result = run([cli, 'app', 'install'])
    assert.equal(result.status, 1); assert.match(result.stderr, /app remove/); assert.equal(events(), '')
  }
})

test('项目复核：没有启动记录的旧 hub 只能在核实当前 PID 运行的是旧构建后原地升级', t => {
  const { home, share, config, settings, health, cli, run, events } = runningApp(t)
  const { mode, ...before } = config
  save(settings, { ...before, hub: 'http://hub.invalid', projectsRoot: 'Project' })
  const original = readFileSync(settings, 'utf8')
  rmSync(join(share, 'app-mode.json')); rmSync(health)
  const contents = join(home, 'Applications/Bruma.app/Contents'), exe = join(contents, 'MacOS/Bruma')
  const stampFile = join(contents, 'Resources/stamp')
  mkdirSync(join(contents, 'Resources'), { recursive: true }); mkdirSync(join(contents, 'MacOS'))
  writeFileSync(exe, '旧版')
  appendFileSync(join(home, 'trap.cjs'), `
    const sync = cp.spawnSync
    cp.spawnSync = (cmd, args, options) => {
      if (!cmd.endsWith('lsof')) return sync(cmd, args, options)
      const matches = args.includes('-a') && args[args.indexOf('-p') + 1] === '${process.pid}' &&
        args[args.indexOf('-d') + 1] === 'txt' && args.includes(${JSON.stringify(exe)}) && process.env.MATCH
      return matches ? { status: 0, stdout: 'p${process.pid}\\n' } : { status: 1, stdout: '' }
    }
    require('node:module').syncBuiltinESMExports()`)
  const install = match => run([cli, 'app', 'install'], {}, { MATCH: match })
  writeFileSync(stampFile, '未知版本')
  assert.equal(install('1').status, 1); assert.equal(events(), '')
  // ea079b2 的 mac/app 和构建参数指纹。仅有磁盘上的旧程序，不能证明运行的是它。
  writeFileSync(stampFile, 'aa8974cc6624f6f2321364d3e357feaecdebd4f9802d5f5a92b02e3f470d4138')
  assert.equal(install('').status, 1); assert.equal(events(), '')
  const upgraded = install('1')
  assert.equal(upgraded.status, 0, upgraded.stderr)
  assert.equal(events(), 'HUP\nfetch http://hub.invalid/health\n')
  assert.equal(readFileSync(settings, 'utf8'), original)
  assert.notEqual(readFileSync(exe, 'utf8'), '旧版')
})

test('安装复核：过期批次仅刷新时间不算换上，同进程新批次才算', { timeout: 10000 }, async t => {
  const { cli, start, events, health, beat } = runningApp(t)
  save(health, { ...beat, heartbeat: Date.now() - 60000 })
  const installing = start([cli, 'app', 'install'])
  await until(() => events() === 'HUP\n')
  await wait(1200)
  assert.equal(installing.exitCode, null, '旧批次更新时间不能验收')
  save(health, { ...beat, generation: 'after', heartbeat: Date.now() })
  const result = await installing.done
  assert.equal(result.code, 0, result.errors)
})

test('安装复核：切独立时更新已装的旧 hook 副本，不替其他用户挂 hook', { timeout: 12000 }, async t => {
  const { home, settings, share, calls, entry, cli, start, run, quiet } = setup(t)
  const spool = join(share, 'sync-spool'), guard = join(share, 'guard.mjs'), sync = join(share, 'sync.mjs')
  for (const dir of [spool, join(home, '.claude'), join(home, '.codex'), join(home, '.config/alma')]) mkdirSync(dir, { recursive: true })
  save(settings, { hub: 'http://hub.invalid' })
  writeFileSync(join(home, 'loaded'), '')
  // 旧脚本无模式判断，直接发请求；settings 也是旧副本。
  writeFileSync(join(share, 'settings.mjs'), 'export const old = true')
  writeFileSync(sync, `if (process.argv[2] === '--flush') await fetch(process.env.BRUMA_URL + '/sync').catch(() => {})`)
  writeFileSync(guard, `await fetch(process.env.ALMA_API_URL + '/workspace').catch(() => {})`)
  save(join(spool, 'old.json'), { id: 'old' })
  const claude = join(home, '.claude/settings.json'), alma = join(home, '.config/alma/hooks.json')
  const prior = { hooks: { Stop: [{ hooks: [{ command: 'node ' + sync + ' claude' }] }] } }
  save(claude, prior); save(alma, { hooks: { 'tool.willExecute': [{ hooks: [{ command: 'node ' + guard }] }] } })
  const exercise = () => {
    for (const args of [[sync, '--flush'], [guard]]) {
      const result = run(args, { hook: 'tool.willExecute', input: { tool: 'Bash', context: { threadId: 'test' }, args: { command: 'npm test' } } })
      assert.equal(result.status, 0, result.stderr)
    }
  }
  exercise(); assert.match(readFileSync(calls, 'utf8'), /hub.invalid\/sync\nfetch http:\/\/alma.invalid/); rmSync(calls)
  assert.equal(run([cli, 'app', 'remove']).status, 0)
  const install = start([cli, 'app', 'install', '--mode', 'standalone'])
  await until(() => existsSync(join(home, 'loaded')))
  const child = start([entry, '--settings', settings])
  const result = await install.done
  assert.equal(result.code, 0, result.errors)
  exercise(); quiet(); assert.deepEqual(readdirSync(spool), ['old.json'])
  assert.deepEqual(read(claude), prior); assert.ok(!existsSync(join(home, '.codex/hooks.json')))
  child.kill('SIGTERM'); await child.done
})

test('安装复核：旧模式补发 51 条，第一批确认时切独立，最后一条不发不删', t => {
  const { home, settings, share, calls, release, run } = setup(t)
  const spool = join(share, 'sync-spool')
  mkdirSync(spool); save(settings, { hub: 'http://hub.invalid' })
  for (let i = 0; i < 51; i++) save(join(spool, `${String(i).padStart(2, '0')}.json`), { id: i })
  appendFileSync(join(home, 'trap.cjs'), `
    global.fetch = async (url, init) => {
      const fs = require('node:fs')
      fs.appendFileSync(process.env.CALLS, url + ' ' + JSON.parse(init.body).events.length + '\\n')
      fs.writeFileSync(${JSON.stringify(settings)}, JSON.stringify({ mode: 'standalone' }))
      return { ok: true }
    }`)
  const result = run([join(release, 'mac/hooks/sync.mjs'), '--flush'])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual([readFileSync(calls, 'utf8'), readdirSync(spool)], ['http://hub.invalid/sync 50\n', ['50.json']])
  assert.deepEqual(read(join(spool, '50.json')), { id: 50 })
})

function projects(t) {
  const ctx = setup(t)
  const { home, settings, release, env, cli, run } = ctx
  const root = join(home, 'Project')
  save(settings, { mode: 'standalone', repo: release, worker: 'w', host: 'h', projectsRoot: root, owners: ['example'], exclude: ['private'], log: join(home, 'log'), scanMs: 200 })
  const git = (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, env, encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const repo = (name, url = `https://github.com/example/${name.split('/').at(-1)}.git`) => {
    const cwd = join(root, name)
    mkdirSync(cwd, { recursive: true })
    git(cwd, 'init', '-q', '-b', 'trunk')
    git(cwd, 'remote', 'add', 'origin', url)
    return cwd
  }
  const ok = (...args) => {
    const result = run([cli, ...args, '--json'])
    assert.equal(result.status, 0, `${args}：${result.stderr}`)
    return JSON.parse(result.stdout)
  }
  const fail = (match, ...args) => {
    const result = run([cli, ...args])
    assert.notEqual(result.status, 0, result.stdout)
    assert.match(result.stderr, match)
  }
  return { ...ctx, git, repo, ok, fail, list: () => ok('project', 'list') }
}

test('Bruma.app Dashboard IPC 复用常驻发现与任务，并通过 Worker 写入 CI/CD 开关', { timeout: 15000 }, async t => {
  const { home, release, settings: path } = setup(t)
  const root = join(home, 'Project')
  const config = { repo: release, worker: 'w', host: 'h', projectsRoot: root, owners: ['example'], exclude: [], log: join(home, 'log'), scanMs: 60000 }
  mkdirSync(root)
  save(path, config)
  const original = process.env
  process.env = { ...original, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_GLOBAL: join(home, '.gitconfig') }
  t.after(() => { process.env = original })
  const requests = []
  const gh = async route => { requests.push(route); return route === 'user' ? 'collaborator' : JSON.stringify({ owner: 'Example', push: true }) }
  const worker = standalone(path, config, 'v1', 'dashboard-test', { gh })
  const stop = worker.start()
  t.after(stop)
  const health = join(home, '.local/share/bruma/worker-health.json')

  await until(() => existsSync(health) && read(health).scan.status === 'ready')
  const state = read(health)
  const call = request => callWorkerIPC({ online: true, generation: state.generation }, request)
  const dashboard = await call({ action: 'dashboard' })
  assert.deepEqual(dashboard.projects, [])
  assert.deepEqual(dashboard.tasks, [])
  assert.equal(dashboard.scan.status, 'ready')
  assert.deepEqual(dashboard.cicd, { enabled: true, runnable: true, cdRunnable: true, reason: '按项目配置运行 CI/CD' })

  const demo = join(home, 'Elsewhere/demo')
  mkdirSync(join(home, 'Elsewhere'), { recursive: true })
  mkdirSync(demo, { recursive: true })
  spawnSync('git', ['init', '-q', '--template=/dev/null', '-b', 'trunk'], { cwd: demo, env: { ...process.env, HOME: home, GIT_ALLOW_PROTOCOL: 'file' } })
  spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/example/demo.git'], { cwd: demo, env: { ...process.env, HOME: home, GIT_ALLOW_PROTOCOL: 'file' } })
  const ignore = join(home, '.config/git/ignore')
  mkdirSync(join(home, '.config/git'), { recursive: true })
  writeFileSync(ignore, '.bruma/\n')
  spawnSync('git', ['config', '--global', 'core.excludesFile', ignore], { cwd: demo, env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' } })
  const inspected = await call({ action: 'inspect-project', path: demo })
  assert.equal(inspected.project.registered, false)
  assert.equal(inspected.project.path, demo)
  const registered = await call({ action: 'register-project', path: demo, description: '示例项目', integration: 'none' })
  assert.equal(registered.project.registered, true)
  assert.equal(readFileSync(join(demo, '.bruma/project.yml'), 'utf8'), 'description: 示例项目\nintegration: none\n')
  assert.equal(readFileSync(projectPathFile(path, demo), 'utf8'), demo)
  const afterRegister = await call({ action: 'inspect-project', path: demo })
  assert.equal(afterRegister.project.registered, true)
  assert.equal(afterRegister.project.cd, false)
  const existing = composeLocalProjectFile({ description: '示例项目', integration: 'full', project: 'ci: { stages: { test: npm test } }\n', publish: './deploy.sh' })
  writeFileSync(join(demo, '.bruma/project.yml'), existing)
  const disabledAgain = await call({ action: 'register-project', path: demo, description: '示例项目', integration: 'none' })
  assert.equal(disabledAgain.project.registered, true)
  const paused = await call({ action: 'inspect-project', path: demo })
  const pausedProject = paused.project
  assert.equal(pausedProject?.deliveryEligible, true)
  assert.equal(pausedProject?.cd, false)
  assert.equal(pausedProject?.configuredCI, true)
  assert.equal(pausedProject?.configuredCD, true)
  assert.equal(localConfig(readFileSync(join(demo, '.bruma/project.yml'), 'utf8')).integration, 'none')
  await call({ action: 'set-cicd', enabled: false })
  assert.deepEqual(requests, [])
  const register = { action: 'register-project', path: demo, integration: 'full', draft: true }
  await assert.rejects(call(register), /confirm-external-owner/)
  const draft = await call({ ...register, confirmExternalOwner: true })
  assert.equal(draft.project.configState, 'draft')
  assert.match(readFileSync(join(demo, '.bruma/project.yml'), 'utf8'), /npm test/)
  save(join(demo, '.bruma/project.yml'), { description: 'demo', cd: { merge: 'merge' } })
  const pending = (await call({ action: 'inspect-project', path: demo })).project
  assert.equal(pending.configState, 'pending-confirm')
  const confirm = { action: 'confirm-project', path: demo, revision: pending.revision, repo: pending.repo }
  await assert.rejects(call({ ...confirm, confirmExternalOwner: 'true' }), /confirm-external-owner/)
  assert.equal((await call({ ...confirm, confirmExternalOwner: true })).project.configState, 'approved')
  assert.equal(readApprovedConfig(path, demo).externalOwner, true)
  assert.deepEqual(requests, Array(4).fill(['user', 'repos/example/demo']).flat())
  assert.deepEqual(await call({ action: 'dashboard' }).then(result => result.cicd), { enabled: false, runnable: false, cdRunnable: false, reason: '总开关关闭' })
  assert.deepEqual(read(join(home, '.local/share/bruma/worker.json')), { enabled: false })
})

test('项目复核：按实际拉取地址认归属，展开 insteadOf 后再去重', t => {
  const { repo, git, list, ok, fail, quiet } = projects(t)
  const good = repo('good'), foreign = repo('foreign', 'https://github.com/other/foreign')
  git(good, 'config', '--add', 'remote.origin.url', 'https://github.com/other/good')
  git(foreign, 'config', '--add', 'remote.origin.url', 'https://github.com/example/foreign')
  git(repo('none'), 'remote', 'remove', 'origin')
  const alias = repo('alias', 'mine:Real.git')
  git(alias, 'config', 'url.https://github.com/Example/.insteadOf', 'mine:')
  const first = list()
  assert.deepEqual(first.problems, [])
  assert.deepEqual(first.projects, [])
  assert.equal(ok('project', 'register', good, '--description', '本人').repo, 'example/good')
  assert.equal(ok('project', 'register', foreign, '--description', '非本人').registered, true)
  const empty = repo('no-remote')
  git(empty, 'remote', 'remove', 'origin')
  assert.equal(ok('project', 'register', empty, '--description', 'local').registered, true)
  assert.equal(ok('project', 'register', alias, '--description', '别名').repo, 'example/real')
  ok('project', 'register', repo('same', 'git@github.com:example/real.git'), '--description', '副本')
  assert.deepEqual(list().problems.filter(p => p.deliveryError).map(p => p.repo), ['example/real', 'example/real'])
  fail(/重复/, 'project', 'register', alias, '--integration', 'ci', '--check', 'npm test')
  quiet()
})

test('首次回填两层内现有配置及注销路径，此后只读清单，不再遍历项目根或依赖 exclude', t => {
  const { home, repo, settings, share, ok, list, quiet } = projects(t)
  const legacy = (name, suffix = '') => {
    const dir = repo(name)
    writeFileSync(join(dir, '.gitignore'), '.bruma/\n')
    mkdirSync(join(dir, '.bruma'))
    writeFileSync(join(dir, '.bruma/project.yml' + suffix), 'description: old\n')
    return dir
  }
  // 项目盘还没挂载时不能把迁移标成已完成。
  assert.deepEqual(list().projects, [])
  assert.equal(existsSync(join(share, 'project-paths/.migrated')), false)
  const dir = legacy('private/app'), paused = legacy('paused', '.disabled')
  legacy('a/b/c'); repo('unregistered')
  const first = list()
  assert.deepEqual(first.projects.map(p => p.path).sort(), [dir, paused].sort())
  assert.equal(first.projects.find(p => p.path === paused).disabled, true)
  for (const path of [dir, paused]) assert.equal(readFileSync(projectPathFile(settings, path), 'utf8'), path)
  assert.ok(existsSync(join(share, 'project-paths/.migrated')))
  const later = legacy('private/later')
  appendFileSync(join(home, 'trap.cjs'), `
    const fs = require('node:fs'), dirs = fs.readdirSync
    fs.readdirSync = (dir, ...args) => {
      if (dir === process.env.HOME + '/Project') fail('不应再次扫描项目根')
      return dirs(dir, ...args)
    }
    require('node:module').syncBuiltinESMExports()`)
  assert.equal(list().projects.length, 2)
  assert.ok(ok('project', 'register', later).registered)
  assert.equal(list().projects.length, 3)
  ok('project', 'unregister', later)
  assert.equal(readFileSync(projectPathFile(settings, later), 'utf8'), later)
  assert.ok(list().projects.find(p => p.path === later).disabled)
  quiet()
})

test('独立接入校验 gh 写权限与外部 owner，列表和队列准入只读本机批准', async t => {
  const { home, repo, settings, ok, fail, list, quiet } = projects(t)
  save(settings, { ...read(settings), owners: ['obsolete'] })
  const log = join(home, 'access.log')
  const own = repo('own'), other = repo('shared', 'git@github.com:other/shared.git'), denied = repo('readonly')
  const register = dir => ['project', 'register', dir, '--description', 'demo', '--integration', 'cd', '--publish', './deploy.sh']
  ok('project', 'register', denied, '--description', 'demo', '--integration', 'none')
  assert.ok(!existsSync(log))
  assert.equal(ok(...register(own)).configState, 'approved')
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['api --hostname github.com user --jq .login',
    'api --hostname github.com repos/example/own --jq {owner: .owner.login, push: (.permissions.push // false), admin: (.permissions.admin // false)}'])
  fail(/Example.*example\/readonly.*没有写权限.*fork.*none/, ...register(denied), '--confirm-external-owner')
  assert.equal(readApprovedConfig(settings, denied), undefined)
  fail(/无法通过 gh 查询/, ...register(repo('broken')))
  mkdirSync(join(other, '.bruma'), { recursive: true })
  const otherFile = join(other, '.bruma/project.yml')
  writeFileSync(otherFile, composeLocalProjectFile({ description: 'demo', integration: 'cd', publish: './deploy.sh' }))
  fail(/other\/shared.*Example.*--confirm-external-owner/, ...register(other))
  assert.equal(existsSync(join(other, '.bruma')), true)
  assert.equal(ok(...register(other), '--confirm-external-owner').configState, 'approved')
  assert.equal(readApprovedConfig(settings, other).externalOwner, true)
  appendFileSync(join(other, '.bruma/project.yml'), '\n')
  fail(/--confirm-external-owner/, 'project', 'confirm', other)
  ok('project', 'confirm', other, '--confirm-external-owner')
  const before = readFileSync(log, 'utf8')
  assert.equal(list().projects.filter(p => p.configState === 'approved' && p.cd).length, 2)
  writeFileSync(join(other, '.gitignore'), '.bruma/\n')
  assert.equal((await admission(read(settings), other, settings)).repo, 'other/shared')
  assert.equal(readFileSync(log, 'utf8'), before)
  writeFileSync(join(home, 'bin/access'), '#!/bin/sh\nexit 1\n')
  fail(/gh auth login/, ...register(repo('offline')))
  quiet()
})

test('项目复核：新装时显式的相对项目根也从 HOME 算', async t => {
  const { home, entry, settings, cli, start, quiet } = setup(t)
  const root = join(home, 'code')
  mkdirSync(root)
  const install = start([cli, 'app', 'install', '--projects-root', 'code'])
  await until(() => existsSync(join(home, 'loaded')))
  assert.equal(read(settings).projectsRoot, root)
  const child = start([entry, '--settings', settings])
  const result = await install.done
  assert.equal(result.code, 0, result.errors)
  child.kill('SIGTERM'); await child.done
  quiet()
})

test('CD-only draft hint never asks for CI evaluation or JUnit output', () => {
  const hint = configHint({ configState: 'draft', intendedIntegration: 'cd' })
  assert.doesNotMatch(hint, /JUnit|ci\\.evaluate|ci\\.stages/i)
  assert.match(hint, /发布配置/)
})

test('registering an unchanged pending config does not approve it', t => {
  const { repo, settings, ok, list, quiet } = projects(t)
  const dir = repo('demo'), file = join(dir, '.bruma/project.yml')
  const source = `description: demo
integration: cd
cd:
  merge: squash
`
  mkdirSync(join(dir, '.bruma'), { recursive: true })
  writeFileSync(file, source)
  ok('project', 'register', dir, '--description', 'demo')
  const initial = list().projects.find(project => project.path === dir)
  assert.equal(initial.configState, 'pending-confirm')
  const result = ok('project', 'register', dir)
  assert.equal(readFileSync(file, 'utf8'), source)
  assert.equal(result.configState, 'pending-confirm')
  assert.equal(result.cdRunnable, false)
  assert.equal(existsSync(approvedConfigsFile(settings)), false)
  quiet()
})

test('项目复核：相对项目根从 HOME 解析，项目内的 CLI 和常驻发现一致', async t => {
  const { home, settings, repo, cli, env, entry, health, start, quiet } = projects(t)
  const dir = repo('app')
  save(settings, { ...read(settings), projectsRoot: 'Project' })
  const at = (cwd, ...args) => {
    const result = spawnSync(process.execPath, [cli, 'project', ...args, '--json'], { cwd, env, encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  assert.equal(at(home, 'register', dir, '--description', '示例').path, dir)
  assert.equal(at(dir, 'list').projects[0].path, dir)
  const child = start([entry, '--settings', settings])
  await until(() => existsSync(health) && read(health).scan.lastScan)
  assert.equal(read(health).scan.registered, 1)
  child.kill('SIGTERM'); await child.done
  assert.equal(at(dir, 'unregister').registered, false)
  quiet()
})

test('项目身份：worktree 首登只写主仓库，非 main、注销和原样恢复', t => {
  const { home, repo, git, ok, fail, list, quiet } = projects(t)
  const dir = repo('group/demo', 'ssh://git@ssh.github.com:443/Example/DEMO.git')
  const file = join(dir, '.bruma/project.yml'), wt = join(dir, '.worktrees/branch')
  const excludes = join(home, 'ignore rules')
  writeFileSync(excludes, '.worktrees/')
  git(dir, 'config', '--global', 'core.excludesFile', excludes)
  git(dir, 'commit', '-qm', 'initial', '--allow-empty')
  git(dir, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD')
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
  git(dir, 'worktree', 'add', '-q', '-b', 'topic', wt)
  const sub = join(wt, 'sub'); mkdirSync(sub)
  fail(/首次登记需要 --description/, 'project', 'register', sub, '--integration', 'ci', '--check', 'echo ok')
  assert.equal(ok('project', 'register', sub, '--description', '示例').path, dir)
  assert.equal(readFileSync(file, 'utf8'), 'description: 示例\n')
  assert.ok(!existsSync(join(wt, '.bruma')))
  assert.equal(readFileSync(excludes, 'utf8'), '.worktrees/\n.bruma/\n')
  assert.equal(git(dir, 'check-ignore', '.bruma/anything'), '.bruma/anything')
  assert.equal(git(dir, 'status', '--porcelain'), '')
  const { projects: [item], problems } = list()
  assert.deepEqual(problems, [])
  assert.deepEqual([item.repo, item.defaultBranch, item.registered, item.ci, item.cd, item.runnable], ['example/demo', 'trunk', true, false, false, false])
  const source = '# 保留注释\ndescription: 示例\nci: { stages: { test: pass, eval: pass }, check: [test], evaluate: { stage: eval, dir: .bruma/tests, junit: eval.xml } }\ncd: { merge: squash }\n'
  writeFileSync(file, source)
  ok('project', 'register', dir, '--description', '不覆盖')
  ok('project', 'unregister', sub)
  assert.equal(readFileSync(`${file}.disabled`, 'utf8'), source)
  const disabled = list().projects[0]
  assert.deepEqual([disabled.state, disabled.ci, disabled.cd], ['disabled', false, false])
  ok('project', 'register', dir)
  assert.equal(readFileSync(file, 'utf8'), source)
  assert.equal(list().projects[0].cd, true)
  ok('project', 'unregister', dir)
  ok('project', 'register', dir, '--integration', 'ci')
  assert.equal(list().projects[0].ci, true)
  assert.equal(list().projects[0].cd, false)
  quiet()
})

test('共享 review.md 可随代码跟踪，仍拦截本机配置，迁移只取消配置的跟踪', t => {
  const { repo, git, ok, list, fail, quiet } = projects(t)
  const dir = repo('bruma'), folder = join(dir, '.bruma')
  mkdirSync(folder)
  writeFileSync(join(folder, 'review.md'), '# shared review')
  git(dir, 'add', '-f', '.bruma/review.md'); git(dir, 'commit', '-qm', 'review')
  assert.deepEqual(list().projects, [])
  ok('project', 'register', dir, '--description', 'Bruma')
  assert.equal(list().projects[0].registered, true)
  assert.equal(git(dir, 'status', '--porcelain'), '')
  git(dir, 'add', '-f', '.bruma/project.yml'); git(dir, 'commit', '-qm', 'config')
  assert.match(list().problems[0].error, /project.yml 已被 Git 跟踪/)
  fail(/已被 Git 跟踪/, 'project', 'unregister', dir)
  ok('project', 'migrate', dir, '--description', 'Bruma', '--untrack')
  assert.equal(git(dir, 'ls-files', '.bruma'), '.bruma/review.md')
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '.bruma/project.yml')
  assert.deepEqual(list().problems, [])
  quiet()
})

test('登记不受目录和归属限制，注销多余副本即可解除冲突', t => {
  const { repo, ok, fail, list, quiet } = projects(t)
  const dir = repo('private/demo'), clone = repo('copy', 'git@github.com:EXAMPLE/Demo.git')
  const register = path => ['project', 'register', path, '--description', 'test']
  for (const path of [repo('a/b/c'), repo('foreign', 'git@github.com:other/demo.git'), dir]) {
    assert.ok(ok(...register(path)).registered)
  }
  assert.equal(list().projects.find(project => project.path === dir).defaultBranch, null)
  const enable = [...register(clone), '--integration', 'cd', '--publish', './deploy.sh']
  fail(/仓库 example\/demo 重复登记，请注销多余副本/, ...enable)
  assert.equal(ok(...register(clone)).registered, true)
  assert.equal(list().problems.filter(project => project.deliveryError).length, 2)
  assert.equal(ok('project', 'unregister', dir).registered, false)
  assert.equal(ok(...enable).configState, 'approved')
  assert.deepEqual(list().problems, [])
  quiet()
})

test('项目忽略校验拒绝反选、仅单文件、软链、双份与损坏，修好后可恢复', t => {
  const { home, repo, ok, fail, list, quiet } = projects(t)
  const dir = repo('demo'), ignore = join(dir, '.gitignore'), folder = join(dir, '.bruma')
  const active = join(folder, 'project.yml'), saved = `${active}.disabled`
  const register = ['project', 'register', dir, '--description', 'demo']
  writeFileSync(ignore, '!.bruma/\n.bruma/project.yml\n')
  fail(/没有忽略整个/, ...register)
  assert.ok(!existsSync(active))
  writeFileSync(ignore, '.bruma/\n')
  symlinkSync(join(home, 'missing'), saved)
  fail(/普通文件/, ...register); rmSync(saved)
  writeFileSync(saved, 'description: [')
  fail(/YAML/, ...register); assert.equal(readFileSync(saved, 'utf8'), 'description: [')
  rmSync(saved)
  ok(...register)
  writeFileSync(active, 'description: 手写\n')
  writeFileSync(saved, 'description: 已注销\n')
  fail(/同时存在/, ...register); fail(/同时存在/, 'project', 'unregister', dir)
  assert.match(list().problems[0].error, /同时存在/)
  assert.equal(readFileSync(active, 'utf8'), 'description: 手写\n')
  rmSync(saved); ok(...register)
  writeFileSync(ignore, '!.bruma/\n.bruma/*\n')
  assert.match(list().problems[0].error, /没有忽略整个/)
  quiet()
})

test('项目迁移：当前目录、旧配置损坏和空内容都不静默覆盖，首登不隐式导入', t => {
  const { repo, env, cli, ok, fail, quiet } = projects(t)
  const cwd = repo('app'), old = join(cwd, '.bruma/delivery.yml'), active = join(cwd, '.bruma/project.yml')
  mkdirSync(join(cwd, '.bruma'))
  const run = (...args) => spawnSync(process.execPath, [cli, 'project', ...args], { cwd, env, encoding: 'utf8', timeout: 5000 })
  const migrate = ['project', 'migrate', cwd, '--description', 'demo']
  writeFileSync(old, 'publish: [')
  assert.match(run('register', '--description', 'demo').stderr, /project migrate/)
  fail(/YAML/, ...migrate)
  writeFileSync(old, '')
  fail(/旧配置为空/, ...migrate)
  assert.ok(!existsSync(active)); assert.ok(!existsSync(`${old}.bak`))
  writeFileSync(old, 'publish: ./deploy.sh')
  ok(...migrate)
  assert.match(run('list').stdout, /已登记.*CI 无.*CD 已配置，暂停/)
  assert.equal(run('unregister', '--dry').status, 2)
  assert.equal(run('unregister').status, 0)
  assert.equal(run('register').status, 0)
  quiet()
})

test('项目迁移：先核验、先备份，取消跟踪必须显式选择且不动暂存改动', t => {
  const { repo, git, ok, fail, list, quiet } = projects(t)
  const dir = repo('old'), folder = join(dir, '.bruma')
  mkdirSync(folder)
  const box = join(dir, '.boxci.yml'), legacy = join(folder, 'delivery.yml'), file = join(folder, 'project.yml')
  const boxText = '# 旧阶段\nstages: { test: pass }\nlocal: test\n', delivery = 'publish: ./deploy.sh\n'
  writeFileSync(box, boxText); writeFileSync(legacy, delivery)
  git(dir, 'add', '-f', '.bruma/delivery.yml', '.boxci.yml'); git(dir, 'commit', '-qm', 'initial')
  const migrate = ['project', 'migrate', dir, '--description', '旧项目']
  fail(/已被 Git 跟踪/, 'project', 'register', dir)
  fail(/--untrack/, ...migrate)
  assert.deepEqual(list().problems, [])
  writeFileSync(legacy, 'check: missing'); git(dir, 'add', '-f', '.bruma/delivery.yml')
  fail(/暂存改动/, ...migrate, '--untrack')
  assert.equal(git(dir, 'show', ':.bruma/delivery.yml'), 'check: missing')
  git(dir, 'restore', '--staged', '.bruma/delivery.yml')
  fail(/不存在的 ci 阶段/, ...migrate, '--untrack')
  assert.ok(!existsSync(file)); assert.ok(!existsSync(`${legacy}.bak`))
  writeFileSync(legacy, delivery); writeFileSync(`${legacy}.bak`, '旧备份')
  fail(/备份/, ...migrate, '--untrack')
  assert.equal(readFileSync(`${legacy}.bak`, 'utf8'), '旧备份')
  assert.ok(!existsSync(join(folder, 'boxci.yml.bak')))
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '')
  rmSync(`${legacy}.bak`); ok(...migrate, '--untrack')
  assert.equal(readFileSync(`${legacy}.bak`, 'utf8'), delivery)
  assert.equal(readFileSync(legacy, 'utf8'), delivery)
  assert.ok(!existsSync(join(folder, 'boxci.yml.bak')))
  assert.equal(readFileSync(box, 'utf8'), boxText)
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '.bruma/delivery.yml')
  assert.equal(git(dir, 'ls-files'), '.boxci.yml')
  const text = readFileSync(file, 'utf8')
  assert.doesNotMatch(text, /ci:|stages:/); assert.match(text, /cd:/)
  const migrated = list().projects.find(project => project.path === dir)
  assert.equal(migrated.registered, true)
  assert.equal(migrated.configuredCI, false)
  assert.equal(migrated.configuredCD, true)
  assert.equal(migrated.ci, false)
  fail(/已存在，不覆盖/, ...migrate); assert.equal(readFileSync(file, 'utf8'), text)
  quiet()
})

test('项目迁移：已跟踪的 project.yml 只备份和取消跟踪，不重写；不顺带移走其他文件', t => {
  const { repo, git, ok, fail, list, quiet } = projects(t)
  const dir = repo('demo'), folder = join(dir, '.bruma'), file = join(folder, 'project.yml')
  mkdirSync(folder)
  const before = 'description: demo\nstages: { check: pass, eval: pass }\ndelivery: { check: check, evaluate: { stage: eval, dir: .bruma/tests, junit: eval.xml } }\n'
  writeFileSync(file, before); git(dir, 'add', '-f', '.bruma'); git(dir, 'commit', '-qm', 'initial')
  writeFileSync(join(folder, 'other'), '保留'); git(dir, 'add', '-f', '.bruma/other')
  const args = ['project', 'migrate', dir, '--untrack']
  fail(/其他已跟踪文件/, ...args)
  git(dir, 'restore', '--staged', '.bruma/other')
  ok(...args)
  assert.equal(readFileSync(file, 'utf8'), before); assert.equal(readFileSync(`${file}.bak`, 'utf8'), before)
  assert.equal(git(dir, 'ls-files'), '')
  assert.equal(list().projects.find(project => project.path === dir).cd, true)
  quiet()
})

test('项目登记向导保留 CI/CD 配置并按所选能力启停', () => {
  const source = composeLocalProjectFile({ description: 'demo', integration: 'full', project: 'ci: { stages: { test: npm test } }\n', delivery: 'publish: ./deploy.sh\n' })
  const config = localConfig(source)
  assert.deepEqual(config.ci.stages, { test: ['npm test'] })
  assert.equal(config.cd.publish, './deploy.sh')
  const extended = composeLocalProjectFile({ description: 'demo', integration: 'cd', project: source, publish: './other.sh' })
  assert.equal(localConfig(extended).ci, undefined)
  assert.equal(localConfig(extended).cd.publish, './deploy.sh')
  const registered = composeLocalProjectFile({ description: 'demo', integration: 'none', project: source })
  assert.deepEqual(localConfig(registered).configuredCheck, ['test'])
  assert.equal(localConfig(registered).ci, undefined)
  assert.equal(localConfig(registered).cd, undefined)
  assert.equal(localConfig(registered).integration, 'none')
  assert.match(registered, /ci:/)
  assert.match(registered, /cd:/)
  const reenabled = composeLocalProjectFile({ description: 'demo', integration: 'full', project: registered })
  assert.deepEqual(localConfig(reenabled).ci.stages, { test: ['npm test'] })
  assert.equal(localConfig(reenabled).cd.publish, './deploy.sh')
  const ciOnly = composeLocalProjectFile({ description: 'demo', integration: 'ci', project: source })
  const selectedCI = composeLocalProjectFile({ description: 'demo', integration: 'ci', project: 'stages: { verify: npm test }\n', check: 'verify' })
  assert.deepEqual(localConfig(selectedCI).ci.check, ['verify'])
  const newCI = composeLocalProjectFile({ description: 'demo', integration: 'ci', check: 'npm test' })
  assert.deepEqual(localConfig(newCI).ci.stages.test, ['npm test'])
  const cdOnly = composeLocalProjectFile({ description: 'demo', integration: 'cd', project: source })
  assert.equal(localConfig(ciOnly).ci.stages.test[0], 'npm test')
  assert.equal(localConfig(ciOnly).cd, undefined)
  assert.equal(localConfig(cdOnly).ci, undefined)
  assert.equal(localConfig(cdOnly).cd.publish, './deploy.sh')
})

test('登记和迁移忽略 .boxci.yml；深层仓库仅登记与补齐 CI 后加入 Worker 发现', t => {
  const { home, repo, ok, fail, list, quiet } = projects(t)
  const outside = realpathSync(repo('../external/deep/repo'))
  writeFileSync(join(outside, '.boxci.yml'), 'stages: { test: node --test }\n')
  fail(/没有可迁移/, 'project', 'migrate', outside, '--description', '深层项目')
  fail(/填写检查命令/, 'project', 'register', outside, '--description', '深层项目', '--integration', 'ci')
  assert.equal(existsSync(join(outside, '.bruma/project.yml')), false)
  const none = ok('project', 'register', outside, '--description', '深层项目')
  assert.equal(none.configuredCI, false)
  assert.equal(none.registered, true)
  assert.equal(readFileSync(projectPathFile(join(home, '.local/share/bruma/executor.json'), outside), 'utf8'), outside)
  writeFileSync(join(outside, '.bruma/project.yml'), 'description: 深层项目\nci: { stages: { test: node --test, eval: node --test }, check: [test], evaluate: { stage: eval, dir: .bruma/tests, junit: eval.xml } }\n')
  const result = ok('project', 'register', outside, '--integration', 'ci')
  assert.equal(result.registered, true); assert.equal(result.ci, true)
  assert.deepEqual(localConfig(readFileSync(join(outside, '.bruma/project.yml'), 'utf8')).ci.stages, { test: ['node --test'], eval: ['node --test'] })
  assert.equal(list().projects.find(project => project.path === outside).ci, true)
  quiet()
})

test('仅 CI 与完整接入均要求 CI 评估，且无 GitHub origin 拒绝启用 CI/CD', t => {
  const { repo, git, ok, fail, list, quiet } = projects(t)
  const missingEvaluation = repo('missing-evaluation')
  mkdirSync(join(missingEvaluation, '.bruma'), { recursive: true })
  writeFileSync(join(missingEvaluation, '.bruma/delivery.yml'), 'publish: ./deploy.sh\n')
  fail(/接入 CI 需要配置评估阶段/, 'project', 'register', missingEvaluation, '--description', 'missing evaluation', '--check', 'npm test', '--integration', 'ci')
  fail(/接入 CI 需要配置评估阶段/, 'project', 'register', missingEvaluation, '--description', 'missing evaluation', '--check', 'npm test', '--integration', 'full')
  assert.equal(existsSync(join(missingEvaluation, '.bruma/project.yml')), false)

  const localOnly = repo('local-only')
  git(localOnly, 'remote', 'remove', 'origin')
  assert.equal(ok('project', 'register', localOnly, '--description', '纯本地', '--integration', 'none').registered, true)
  fail(/未配置 GitHub origin/, 'project', 'register', localOnly, '--integration', 'cd', '--publish', './deploy.sh')

  const complete = repo('complete')
  mkdirSync(join(complete, '.bruma'), { recursive: true })
  writeFileSync(join(complete, '.bruma/project.yml'), 'description: full\nci: { stages: { test: npm test, eval: npm run evaluate }, check: [test], evaluate: { stage: eval, dir: tests, junit: report.xml } }\ncd: { publish: ./deploy.sh }\n')
  const registered = ok('project', 'register', complete, '--integration', 'full')
  assert.equal(registered.ci, true)
  assert.equal(registered.cd, true)
  assert.equal(list().projects.find(project => project.path === complete).integration, 'full')
  quiet()
})

test('项目配置：独立 CI/CD、旧格式及逐项混用；旧模式不接受新字段', () => {
  const parse = text => localConfig(`description: demo\n${text}`)
  const ci = 'ci: { stages: { test: pass }, local: test }\n'
  assert.deepEqual(parse(ci).local, ['test']); assert.equal(parse(ci).cd, undefined)
  assert.equal(parse('cd: { publish: pass }').ci, undefined)
  assert.equal(parse('cd: { publish: pass }').cd.publish, 'pass')
  assert.equal(parse('ci: {}\ncd: {}').ci, undefined); assert.equal(parse('delivery: {}').cd, undefined)
  assert.deepEqual(parse(ci + 'delivery: { check: test }').cd.check, ['test'])
  assert.deepEqual(parse('stages: { test: pass }\ncd: { check: test }').cd.check, ['test'])
  assert.throws(() => parseProjectFile(`description: test\n${ci}`), /不认识/)
  for (const invalid of [ci + 'stages: {}', 'delivery: {}\ncd: {}', 'cd: { review: .bruma/review.md }', 'ci: { stages: { x: [] } }', 'ci: { stages: { x: pass }, local: y }',
    'cd: { merge: bad }', 'cd: { check: missing }', 'cd: { evaluate: { stage: missing, dir: tests, junit: report } }', 'stages: { x: " " }']) assert.throws(() => parse(invalid), invalid)
})

function fakeDiscovery(home, defaultStatuses = '[]') {
  const base = 'a'.repeat(40), head = 'b'.repeat(40), repo = 'example/demo'
  const script = join(home, 'bin/read-github')
  const pr = { number: 101, draft: false, state: 'open', head: { ref: 'topic', sha: head, repo: { full_name: repo } }, base: { ref: 'trunk', sha: base } }
  writeFileSync(script, `#!/bin/sh
    if test "$4" = graphql && test "$5:$6:$7" = '-X:POST:-f'; then
      printf '%s' '{"data":{"r0":{"defaultBranchRef":{"name":"trunk","target":{"oid":"${base}"}},"pullRequests":{"pageInfo":{"hasNextPage":true},"nodes":[]}}}}'; exit 0
    fi
    test "$1:$2:$3:$#" = 'api:--hostname:github.com:4' || { printf 'unexpected gh' >> "$CALLS"; exit 1; }
    printf '%s\\n' "$4" >> "$HOME/routes"
    case "$4" in
      repos/example/demo) printf '%s' '{"full_name":"example/demo","default_branch":"trunk"}' ;;
      */branches/trunk) printf '%s' '{"commit":{"sha":"${base}"}}' ;;
      */pulls/101) printf '%s' '${JSON.stringify(pr)}' ;;
      */pulls*page=1) printf '%s' '${JSON.stringify(Array(100).fill({ ...pr, draft: true }))}' ;;
      */pulls*page=2) printf '%s' '[${JSON.stringify(pr)}]' ;;
      */commits/${head}/statuses*) if test -f "$HOME/fail"; then printf '%s' '[{"context":"bruma/confirm","state":"pending"}]'; else printf '%s' '${defaultStatuses}'; fi ;;
      */commits/${base}) printf '%s' '{"sha":"${base}","files":[{"filename":"src/app"}]}' ;;
      */commits/${base}/statuses*) printf '%s' '[{"context":"bruma/publish","state":"success"}]' ;;
      */commits/${base}/pulls*) printf '[]' ;;
      *) printf '%s' "$4" >> "$CALLS"; exit 1 ;;
    esac`, { mode: 0o755 })
}

test('任务常驻入口：重启、重开和恢复登记立即查第二页；只登记和 off 不查，手动不走旧交付', { timeout: 30000 }, async t => {
  const { home, repo, git, cli, entry, release, settings, health, start, ok, fail, run, quiet } = projects(t)
  const dir = repo('demo'), routes = join(home, 'routes')
  save(settings, { ...read(settings), scanMs: 90000 })
  for (const file of ['mac/executor/mac.ts', 'mac/executor/delivery.ts']) writeFileSync(join(release, file), `throw Error('不应加载旧交付')`)
  const ship = join(release, 'mac/cli/ship.ts')
  writeFileSync(ship, readFileSync(ship, 'utf8').replace('Promise<Shipped> {', `Promise<Shipped> { throw Error('不应调用旧 ship');`))
  ok('project', 'register', dir, '--description', 'demo')
  fakeDiscovery(home, '[{"context":"bruma/merge","state":"failure"}]')
  const args = [entry, '--settings', settings], scanned = check => until(() => existsSync(health) && check(read(health)))
  const has = state => scanned(h => h.tasks?.some(task => task.number === 101 && task.state === state))
  const count = () => readFileSync(routes, 'utf8').split('\n').filter(s => s.includes('/pulls?') && s.endsWith('&page=2')).length
  const child = start(args)
  await scanned(h => h.scan.status === 'ready')
  assert.ok(!existsSync(routes))
  ok('worker', 'cicd', 'off'); fail(/总开关关闭/, 'ship')
  writeFileSync(join(dir, '.bruma/project.yml'), 'description: demo\nci: { stages: { test: never-run, eval: never-run }, check: [test], evaluate: { stage: eval, dir: .bruma/tests, junit: eval.xml } }\n')
  ok('project', 'confirm', dir)
  await scanned(h => !h.cicd.enabled)
  assert.ok(!existsSync(routes))
  ok('worker', 'cicd', 'on'); await has('failed')
  const manual = ok('ship', 'example/demo#101')
  assert.equal(manual.task.key, read(health).tasks.find(task => task.number === 101).key)
  fail(/未配置发布/, 'ship', 'publish', '--directory', dir)
  assert.equal(git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/trunk')
  assert.match(run([cli, 'worker', 'cicd', 'status']).stdout, /example\/demo#101.*failed/)
  assert.equal(ok('project', 'list').health.branches['example/demo'].branch, 'trunk')
  ok('worker', 'cicd', 'off'); await scanned(h => !h.cicd.enabled)
  const first = count()
  writeFileSync(join(home, 'fail'), '')
  ok('worker', 'cicd', 'on'); await has('manual'); assert.ok(count() > first)
  ok('project', 'unregister', dir); await has('cancelled')
  const second = count(); rmSync(join(home, 'fail'))
  const reRegistered = ok('project', 'register', dir)
  assert.equal(reRegistered.configState, 'pending-confirm')
  fail(/人工确认/, 'ship', 'example/demo#101')
  ok('project', 'confirm', dir)
  await has('failed'); assert.ok(count() > second)
  child.kill('SIGTERM'); await child.done
  const third = count(); writeFileSync(join(home, 'fail'), '')
  const restart = start(args); await has('manual'); assert.ok(count() > third)
  restart.kill('SIGTERM'); await restart.done; quiet()
})

test('常驻 ship 注入：真实登记准入、手动和自动同一把锁，写前发现 origin 变更', { timeout: 15000 }, async t => {
  const { home, release, settings, health, repo, git, ok, start, quiet } = projects(t)
  const dir = repo('demo')
  ok('project', 'register', dir, '--description', 'demo')
  writeFileSync(join(dir, '.bruma/project.yml'), 'description: demo\nci: { stages: { test: never-run, eval: never-run }, check: [test], evaluate: { stage: eval, dir: .bruma/tests, junit: eval.xml } }\n')
  ok('project', 'confirm', dir)
  save(settings, { ...read(settings), scanMs: 90000 })
  fakeDiscovery(home)
  const entry = join(release, 'inject.mjs')
  writeFileSync(entry, `import { standalone } from './mac/executor/standalone.mjs'
    import { discoverLocal } from './mac/executor/local-projects.mjs'
    import { readFileSync, existsSync, appendFileSync } from 'node:fs'
    import { setTimeout as wait } from 'node:timers/promises'
    const path = process.argv[2], settings = JSON.parse(readFileSync(path))
    const [project] = (await discoverLocal(settings)).projects
    const record = msg => appendFileSync(process.env.HOME + '/actions', msg + '\\n')
    const worker = standalone(path, settings, 'v1', 'test', { ship: ({ task }) => [
      { name: '测试', capability: 'ci', run: async ({ write }) => {
        const first = worker.ship(project, task)
        record(first === worker.ship(project, task) && first.task.state === 'running' ? '共享' : '重复')
        while (!existsSync(process.env.HOME + '/resume')) await wait(20)
        await write(() => record('不应写'))
      } }
    ] })
    const stop = worker.start()
    process.on('SIGTERM', async () => { await stop(); process.exit(0) })`)
  const child = start([entry, settings])
  await until(() => existsSync(health) && read(health).tasks?.some(task => task.state === 'running'))
  git(dir, 'remote', 'set-url', 'origin', 'https://github.com/example/changed.git')
  writeFileSync(join(home, 'resume'), '')
  await until(() => read(health).tasks?.some(task => task.state === 'cancelled' && /仓库/.test(task.reason)))
  assert.equal(readFileSync(join(home, 'actions'), 'utf8'), '共享\n')
  assert.doesNotMatch(readFileSync(health, 'utf8'), /never-run/)
  child.kill('SIGTERM'); assert.equal((await child.done).code, 0); quiet()
})

test('项目常驻发现与列表一致：关闭、损坏和修复不影响发现，不加载交付引擎或执行阶段', { timeout: 25000 }, async t => {
  const { repo, ok, fail, list, home, release, entry, share, settings, health, start, quiet } = projects(t)
  const dir = repo('demo'), file = join(dir, '.bruma/project.yml'), control = join(share, 'worker.json')
  const before = read(settings)
  fakeDiscovery(home, '[{"context":"bruma/merge","state":"failure"}]')
  writeFileSync(join(release, 'mac/executor/delivery.ts'), `throw Error('不应加载旧交付')`)
  const toggle = arg => ok('worker', 'cicd', arg).cicd
  assert.equal(toggle('status').enabled, true)
  assert.equal(toggle('off').enabled, false); assert.equal(toggle('status').enabled, false)
  const child = start([entry, '--settings', settings])
  const scanned = check => until(() => existsSync(health) && check(read(health)))
  await scanned(h => h.scan.registered === 0 && !h.cicd.enabled)
  const at = read(health).scan.lastScan
  ok('project', 'register', dir, '--description', 'demo')
  await scanned(h => h.scan.registered === 1 && h.scan.lastScan > at)
  writeFileSync(file, 'description: [')
  await scanned(h => h.scan.problems > 0 && h.scan.registered === 0)
  assert.match(ok('health').scan.error, /YAML/); assert.match(list().problems[0].error, /YAML/)
  writeFileSync(control, '{')
  fail(/损坏/, 'worker', 'cicd', 'on'); assert.equal(readFileSync(control, 'utf8'), '{')
  await scanned(h => h.cicd.error && !h.cicd.runnable)
  save(control, { enabled: false })
  writeFileSync(file, 'description: demo\nci: { stages: { test: never-run, eval: never-run }, check: [test], evaluate: { stage: eval, dir: .bruma/tests, junit: eval.xml } }\ncd: { publish: never-run }\n')
  assert.deepEqual(toggle('on'), { enabled: true, runnable: true, cdRunnable: true, reason: '按项目配置运行 CI/CD' })
  ok('project', 'confirm', dir)
  await scanned(h => h.scan.status === 'ready' && h.scan.registered === 1 && h.cicd.enabled && h.cicd.runnable && h.cicd.cdRunnable && h.tasks.some(task => task.number === 101 && task.state === 'failed'))
  const result = list()
  assert.equal(result.projects[0].runnable, true); assert.equal(result.health.online, true)
  ok('project', 'unregister', dir)
  await scanned(h => h.scan.registered === 0)
  assert.deepEqual(read(settings), before)
  child.kill('SIGTERM'); assert.equal((await child.done).code, 0); assert.ok(!existsSync(health))
  save(settings, { hub: 'http://hub.invalid' })
  fail(/只用于本机独立模式/, 'project', 'list'); fail(/只用于本机独立模式/, 'worker', 'cicd', 'off')
  assert.equal(read(control).enabled, true)
  quiet()
})

test('独立 CLI 离线不自启；安装 guard 共用主仓库准入，关闸不关构建和标题护栏', { timeout: 40000 }, t => {
  const { home, share, settings, cli, repo, git, run, calls, ok, quiet } = projects(t)
  const dir = repo('demo'), work = join(dir, '.worktrees/topic'), file = join(dir, '.bruma/project.yml')
  git(dir, 'commit', '--allow-empty', '-qm', 'chore: start')
  git(dir, 'worktree', 'add', '-q', '-b', 'topic', work)
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
  mkdirSync(join(home, '.claude')); mkdirSync(join(home, '.codex'))
  ok('hooks', 'install')
  assert.equal(readFileSync(calls, 'utf8'), 'gh\n'); rmSync(calls)
  const names = ['guard', 'handoff', 'settings', 'docs-check', 'private-words', 'sync'].map(name => `${name}.mjs`)
  assert.deepEqual(readdirSync(share).filter(name => name.endsWith('.mjs')).sort(), names.sort())
  const guard = (cwd, command, code) => {
    const result = run([join(share, 'guard.mjs')], { tool_name: 'Bash', tool_input: { command }, cwd })
    assert.equal(result.status, code, `${command} ${result.stderr}`)
  }
  for (const args of [['ship'], ['ship', 'example/demo#1'], ['pending'], ['approve', 'old']]) {
    const offline = run([cli, ...args], {}, {}, work)
    assert.equal(offline.status, 75, offline.stderr); assert.match(offline.stderr, /Worker 不在线/)
  }
  ok('project', 'register', dir, '--description', 'demo')
  const command = 'git push origin HEAD:trunk'
  mkdirSync(join(work, '.bruma')); save(join(work, '.bruma/project.yml'), { description: 'fake', cd: { merge: 'merge' } })
  guard(work, command, 0)
  const ci = { stages: { test: ['never'], eval: ['never'] }, check: ['test'], evaluate: { stage: 'eval', dir: '.bruma/tests', junit: 'eval.xml' } }, cd = { merge: 'merge' }
  save(file, { description: 'demo', ci }); guard(work, 'gh pr create', 0); guard(work, 'gh pr merge 1', 2); guard(work, command, 2); guard(work, 'npm test', 0)
  ci.box = '4c8g'
  save(file, { description: 'demo', integration: 'none', ci }); guard(work, 'npm test', 2)
  save(file, { description: 'demo', ci, cd }); rmSync(join(work, '.bruma/project.yml'))
  for (const cwd of [dir, work]) {
    guard(cwd, command, 2); guard(cwd, 'gh pr create --draft', 0); guard(cwd, 'gh pr merge 1', 2)
    guard(cwd, 'gh pr create -R other/app', 0); guard(cwd, 'gh pr merge 1 -R other/app', 0)
  }
  guard(home, 'gh pr merge 1 -R EXAMPLE/DEMO', 2); guard(home, 'gh pr create --repo=example/demo', 0)
  const localRepo = repo('pure-local')
  git(localRepo, 'remote', 'remove', 'origin')
  ok('project', 'register', localRepo, '--description', '纯本地')
  guard(localRepo, 'git commit -m "本地提交"', 2)
  guard(localRepo, 'git commit -m "feat: add report"', 0)
  guard(localRepo, 'git push origin HEAD:trunk', 0)
  ok('worker', 'cicd', 'off'); guard(work, command, 0); guard(work, 'gh pr merge 1', 0)
  guard(work, 'npm test', 2); guard(work, 'git commit -m bad', 2); guard(work, 'git worktree add ../../bad', 2)
  assert.match(run([cli, 'ship'], {}, {}, work).stderr, /总开关关闭/)
  ok('worker', 'cicd', 'on'); guard(work, command, 2)
  save(file, { description: 'demo', cd, delivery: cd }); guard(work, command, 0)
  save(file, { description: 'demo', delivery: cd }); guard(work, command, 2)
  const before = read(settings); save(settings, { ...before, exclude: ['demo'], owners: ['elsewhere'] })
  guard(work, command, 2); guard(work, 'git commit -m bad', 2); guard(work, 'go build ./...', 2)
  save(settings, before)
  const unregistered = repo('group/new')
  for (const cmd of ['go build ./...', 'git commit -m bad', 'git worktree add ../copy']) guard(unregistered, cmd, 0)
  ok('project', 'unregister', work); guard(work, command, 0); guard(home, 'gh pr merge 1 -R example/demo', 0)
  ok('hooks', 'remove'); assert.deepEqual(readdirSync(share).filter(name => name.endsWith('.mjs')), [])
  quiet()
})

test('独立状态文本区分已经发出的命令和关闸后的剩余步骤', t => {
  const { settings, health, cli, run, quiet } = projects(t)
  save(health, { ...read(settings), pid: process.pid, instance: 'one', generation: 'one', heartbeat: Date.now(),
    scan: { status: 'ready' }, cicd: { runnable: false }, tasks: [{ repo: 'example/sample', merge: 'a'.repeat(40), state: 'paused', reason: '总开关关闭',
      sent: { sha: 'b'.repeat(40), attempt: 1 }, writes: ['版本推送', '发布'], remaining: ['发布', '核对'] }] })
  const result = run([cli, 'worker', 'cicd', 'status'])
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /已写：版本推送、发布；已发出：bbbbbbbb；待对账或继续：发布、核对/); quiet()
})

test('常驻 CD-only 生产入口：只写合并意图和指定 head 的 PUT，旧交付、模型和 shell 均不启动', { timeout: 15000 }, async t => {
  const { repo, git, ok, home, entry, health, settings, start, quiet, list, release } = projects(t)
  const dir = repo('demo'), origin = join(home, 'origin.git')
  save(settings, { ...read(settings), scanMs: 90000 })
  for (const name of ['mac.ts', 'delivery.ts']) writeFileSync(join(release, 'mac/executor', name), `throw Error('不应加载旧交付')`)
  git(dir, 'init', '-q', '--bare', origin)
  writeFileSync(join(dir, 'demo'), 'base'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'initial')
  const base = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'switch', '-qc', 'topic'); writeFileSync(join(dir, 'demo'), 'head'); git(dir, 'commit', '-qam', 'new')
  const head = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'push', '-q', origin, 'trunk', 'topic', 'topic:refs/pull/1/head')
  ok('project', 'register', dir, '--description', 'demo')
  save(join(dir, '.bruma/project.yml'), { description: 'demo', cd: { merge: 'merge' } })
  ok('project', 'confirm', dir)
  const pr = { number: 1, state: 'open', head: { ref: 'topic', sha: head, repo: { full_name: 'example/demo' } }, base: { ref: 'trunk', sha: base } }
  appendFileSync(join(home, 'trap.cjs'), `
    const fs = require('node:fs'), root = process.env.HOME, original = cp.execFile, statuses = []
    cp.spawn = () => fail('unexpected spawn')
    cp.execFile = (cmd, args, ...rest) => {
      if (cmd === 'git' && args.includes('fetch')) args = args.map(x => x === 'origin' ? root + '/origin.git' : x)
      if (cmd !== 'gh') return original(cmd, args, ...rest)
      const send = value => rest.at(-1)(null, JSON.stringify(value), '')
      if (args[3] === 'graphql') return send({})
      const route = args[3].split('?')[0].slice('repos/example/demo'.length)
      if (args[5] === 'POST' && route === '/statuses/${head}' && args.includes('context=bruma/merge')) {
        statuses.push({ context:'bruma/merge', state:'pending', description:args.find(v => v.startsWith('description=')).slice(12) })
        return send({})
      }
      if (args[5] === 'PUT' && route === '/pulls/1/merge' && args.includes('sha=${head}') && args.includes('merge_method=merge')) {
        fs.appendFileSync(root + '/merged', String(statuses.length)); return send({ merged:true, sha:'${'c'.repeat(40)}' })
      }
      const result = ({ '': {full_name:'example/demo', default_branch:'trunk'}, '/branches/trunk': { commit:{ sha:'${base}' } },
        '/pulls':[${JSON.stringify(pr)}], '/pulls/1':${JSON.stringify(pr)}, '/commits/${head}/statuses':statuses })[route]
      if (!result || args[5]) fail('unexpected gh ' + route)
      return send(result)
    }
    cp.execFile[require('node:util').promisify.custom] = original[require('node:util').promisify.custom]
    require('node:module').syncBuiltinESMExports()`)
  const child = start([entry, '--settings', settings])
  await until(() => existsSync(health) && read(health).tasks?.some(t => !['queued', 'running'].includes(t.state)))
  const [row] = read(health).tasks
  assert.equal(row.state, 'success', JSON.stringify(row)); assert.equal(readFileSync(join(home, 'merged'), 'utf8'), '1')
  assert.equal(list().projects[0].cdRunnable, true)
  child.kill('SIGTERM'); await child.done; quiet()
})

test('常驻生产入口：真实合并和本机 BoxCI，模型无工具，只写隐藏原件、头状态和评论', { timeout: 25000 }, async t => {
  const { repo, git, ok, home, entry, health, settings, start, quiet, list } = projects(t)
  const dir = repo('demo'), origin = join(home, 'origin.git')
  save(settings, { ...read(settings), scanMs: 90000, evaluate: [{ env: 'MODEL_TOKEN', model: 'fake' }] })
  mkdirSync(join(home, '.config/bruma'), { recursive: true })
  writeFileSync(join(home, '.config/bruma/jev.env'), 'JEV_BASE_URL=https://model.invalid\nMODEL_TOKEN=dummy\n')
  const bin = join(home, '.local/bin'); mkdirSync(bin, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))
  writeFileSync(join(bin, 'instabox'), '#!/bin/sh\necho unexpected >> "$HOME/calls"; exit 1', { mode: 0o755 })
  git(dir, 'init', '--bare', '-q', origin)
  writeFileSync(join(dir, 'value.mjs'), 'export const value = 1\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'initial')
  const base = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'switch', '-qc', 'topic')
  writeFileSync(join(dir, 'value.mjs'), 'export const value = 2\n'); git(dir, 'commit', '-qam', 'change')
  const head = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'push', '-q', origin, 'trunk', 'topic', 'topic:refs/pull/1/head')
  ok('project', 'register', dir, '--description', 'demo')
  save(join(dir, '.bruma/project.yml'), { description: 'demo', lanes: { critical: ['value.mjs'] }, ci: { local: ['test', 'eval'], stages: {
    test: ['test -z "$MODEL_TOKEN" && test ! -e .bruma/project.yml'], eval: ['node --test --test-reporter=junit .bruma/tests/*.mjs > "$OUT/eval.xml"'],
  }, evaluate: { dir: '.bruma/tests', stage: 'eval', junit: 'eval.xml' } } })
  ok('project', 'confirm', dir)
  const pr = { number: 1, title: '取值', body: '应为 2', state: 'open', head: { ref: 'topic', sha: head, repo: { full_name: 'example/demo' } }, base: { ref: 'trunk', sha: base } }
  // 保留本机发现要核实的 GitHub 身份；所有 Git 传输都指向临时裸库，进程还只允许 file 协议。
  appendFileSync(join(home, 'trap.cjs'), `
    const fs = require('node:fs'), root = process.env.HOME
    const previous = cp.execFile, writes = []
    cp.execFile = (cmd, args, ...rest) => {
      if (cmd === 'git' && args.some(x => ['fetch','ls-remote','push'].includes(x))) {
        if (args.includes('push') && !args.at(-1).endsWith(':refs/bruma/eval/1')) fail('push')
        args = args.map(x => x === 'origin' ? root + '/origin.git' : x)
      }
      if (cmd !== 'gh') return previous(cmd, args, ...rest)
      if (args[3] === 'graphql') {
        if (!args.at(-1).startsWith('query=query {') || !args.at(-1).includes('headRefOid')) fail('unexpected query')
        fs.writeFileSync(root + '/probe', args.at(-1))
        return rest.at(-1)(null, JSON.stringify({ data: { r0: { defaultBranchRef: { name: 'trunk', target: { oid: '${base}' } },
          pullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number: 1, headRefOid: '${head}' }] } } } }), '')
      }
      const route = args[3].split('?')[0].slice('repos/example/demo'.length)
      let result
      if (args[5] === 'POST') {
        if (!['/statuses/${head}', '/issues/1/comments'].includes(route)) fail('write ' + route)
        const fields = Object.fromEntries(args.slice(6).filter((_, i) => i % 2).map(field => [field.split('=')[0], field.slice(field.indexOf('=') + 1)]))
        writes.push(fields); fs.writeFileSync(root + '/writes', JSON.stringify(writes)); result = {}
      } else {
        result = ({ '': {full_name:'example/demo', default_branch:'trunk'}, '/branches/trunk': { commit:{ sha:'${base}' } },
          '/pulls':[${JSON.stringify(pr)}], '/pulls/1':${JSON.stringify(pr)}, '/commits/${head}/statuses':[], '/issues/1/comments':[],
          '/commits/${base}':{sha:'${base}'}, '/commits/${base}/statuses':[], '/commits/${base}/pulls':[] })[route]
        if (!result) fail('read ' + route)
      }
      rest.at(-1)(null, JSON.stringify(result), '')
    }
    cp.execFile[require('node:util').promisify.custom] = previous[require('node:util').promisify.custom]
    require('node:module').syncBuiltinESMExports()
    global.fetch = async (url, options) => {
      if (url !== 'https://model.invalid/v1/chat/completions') fail('fetch ' + url)
      fs.appendFileSync(root + '/model', options.body + '\\n')
      return { ok:true, json:async () => ({choices:[{message:{content:${JSON.stringify(JSON.stringify({ files: [ciFile], cases: [ciItem], gaps: [] }))}}}]}) }
    }`)
  const child = start([entry, '--settings', settings])
  await until(() => existsSync(health) && read(health).tasks?.some(t => t.kind === 'pr' && !['queued', 'running'].includes(t.state)))
  const state = read(health), prTask = state.tasks.find(t => t.kind === 'pr')
  assert.equal(prTask.state, 'success', JSON.stringify(prTask))
  assert.match(readFileSync(join(home, 'probe'), 'utf8'), /defaultBranchRef/)
  assert.doesNotMatch(JSON.stringify(state), /dummy|never-run|--test-reporter/)
  const input = read(join(home, 'model'))
  assert.equal(input.tools, undefined); assert.doesNotMatch(JSON.stringify(input), /dummy|never-run|--test-reporter/)
  assert.deepEqual(read(join(home, 'writes')).map(r => r.context ?? 'comment'), ['bruma/check', prTask.writes.find(w => w.startsWith('bruma/eval/')), 'comment', 'bruma/review'])
  assert.equal(git(dir, 'ls-remote', origin, 'refs/heads/topic').split('\t')[0], head)
  assert.equal(git(dir, 'ls-remote', origin, 'refs/heads/trunk').split('\t')[0], base)
  assert.ok(git(dir, 'ls-remote', origin, 'refs/bruma/eval/1'))
  assert.equal(list().projects[0].runnable, true)
  child.kill('SIGTERM'); await child.done; quiet()
})

test('即时 bruma ship：同仓扫描运行时立即返回排队回执，PR 校验仍失败快速返回', { timeout: 20000 }, async t => {
  const { home, repo, entry, settings, health, start, ok, fail, quiet } = projects(t)
  const dir = repo('demo')
  const base = 'a'.repeat(40), head = 'b'.repeat(40)
  const pr = { number: 202, draft: false, state: 'open', head: { ref: 'feat/instant', sha: head, repo: { full_name: 'example/demo' } }, base: { ref: 'trunk', sha: base } }
  writeFileSync(join(home, 'bin/read-github'), `#!/bin/sh
    if test "$4" = graphql; then printf '%s' '{}'; exit 0; fi
    case "$4" in
      repos/example/demo) printf '%s' '{"full_name":"example/demo","default_branch":"trunk"}' ;;
      */branches/trunk) printf '%s' '{"commit":{"sha":"${base}"}}' ;;
      */pulls/202) printf '%s' '${JSON.stringify(pr)}' ;;
      */pulls\?state=open*) touch "$HOME/entered"; while test ! -f "$HOME/unblock-scan"; do sleep .02; done; printf '%s' '[${JSON.stringify(pr)}]' ;;
      */pulls*) printf '[]' ;;
      */commits/${head}/statuses*) printf '%s' '[{"context":"bruma/merge","state":"failure"}]' ;;
      */commits/${base}) printf '%s' '{"sha":"${base}","files":[{"filename":"src/app"}]}' ;;
      */commits/${base}/statuses*) printf '%s' '[{"context":"bruma/publish","state":"success"}]' ;;
      */commits/${base}/pulls*) printf '[]' ;;
      *) printf '%s' "$4" >> "$CALLS"; exit 1 ;;
    esac`, { mode: 0o755 })
  save(settings, { ...read(settings), scanMs: 90000 })
  ok('project', 'register', dir, '--description', 'demo')
  writeFileSync(join(dir, '.bruma/project.yml'), 'description: demo\nci: { stages: { test: never-run, eval: never-run }, check: [test], evaluate: { stage: eval, dir: .bruma/tests, junit: eval.xml } }\n')
  ok('project', 'confirm', dir)
  const child = start([entry, '--settings', settings])
  await until(() => existsSync(join(home, 'entered')))
  fail(/找不到 PR #203/, 'ship', 'example/demo#203')
  const shipped = ok('ship', 'Example/Demo#202')
  assert.equal(shipped.queued, true)
  assert.equal(shipped.task.number, 202)
  writeFileSync(join(home, 'unblock-scan'), '')
  await until(() => read(health).tasks?.some(task => task.number === 202 && task.state === 'failed'))
  const waited = ok('ship', 'Example/Demo#202', '--wait')
  assert.equal(waited.task.state, 'failed')
  child.kill('SIGTERM'); await child.done; quiet()
})

test('即时 bruma ship：无需等待定时扫描先建单，支持大小写仓库名并拦截仅登记项目', { timeout: 20000 }, async t => {
  const { home, repo, entry, settings, health, start, ok, fail, quiet } = projects(t)
  const dir = repo('demo')
  const base = 'a'.repeat(40), head = 'b'.repeat(40)
  const pr = { number: 202, draft: false, state: 'open', head: { ref: 'feat/instant', sha: head, repo: { full_name: 'example/demo' } }, base: { ref: 'trunk', sha: base } }
  writeFileSync(join(home, 'bin/read-github'), `#!/bin/sh
    if test "$4" = graphql; then printf '%s' '{}'; exit 0; fi
    case "$4" in
      repos/example/demo) printf '%s' '{"full_name":"example/demo","default_branch":"trunk"}' ;;
      */branches/trunk) printf '%s' '{"commit":{"sha":"${base}"}}' ;;
      */pulls/202) printf '%s' '${JSON.stringify(pr)}' ;;
      */pulls*) printf '[]' ;;
      */commits/${head}/statuses*) printf '%s' '[{"context":"bruma/merge","state":"failure"}]' ;;
      */commits/${base}) printf '%s' '{"sha":"${base}","files":[{"filename":"src/app"}]}' ;;
      */commits/${base}/statuses*) printf '%s' '[{"context":"bruma/publish","state":"success"}]' ;;
      */commits/${base}/pulls*) printf '[]' ;;
      *) printf '%s' "$4" >> "$CALLS"; exit 1 ;;
    esac`, { mode: 0o755 })
  save(settings, { ...read(settings), scanMs: 90000 })
  ok('project', 'register', dir, '--description', 'demo')
  const child = start([entry, '--settings', settings])
  await until(() => existsSync(health) && read(health).scan.status === 'ready')
  // 仅登记（未启 CI/CD）时拒绝 ship
  fail(/仅登记，未启用 CI\/CD/, 'ship', 'Example/Demo#202')
  // 启用有效 CI 后，即便列表扫描返回 []（尚未发现 PR #202），ship 仍可立即交接。
  writeFileSync(join(dir, '.bruma/project.yml'), 'description: demo\nci: { stages: { test: never-run, eval: never-run }, check: [test], evaluate: { stage: eval, dir: .bruma/tests, junit: eval.xml } }\n')
  ok('project', 'confirm', dir)
  await until(() => read(health).scan.registered === 1 && !read(health).tasks?.some(task => task.number === 202))
  const shipped = ok('ship', 'Example/Demo#202')
  assert.equal(shipped.queued, true)
  assert.equal(shipped.task.repo, 'example/demo')
  assert.equal(shipped.task.number, 202)
  await until(() => read(health).tasks?.some(task => task.number === 202 && task.state === 'failed'))
  const waited = ok('ship', 'Example/Demo#202', '--wait')
  assert.equal(waited.task.state, 'failed')
  child.kill('SIGTERM'); await child.done; quiet()
})

test('端到端闭环：Hook 放开开 PR 拦合并 → 即时 ship → 评估争议与高风险本机落盘裁决跨重启 → Worker 合并', { timeout: 35000 }, async t => {
  const { repo, git, ok, fail, home, share, cli, entry, health, settings, start, run, quiet } = projects(t)
  const dir = repo('demo'), origin = join(home, 'origin.git')
  save(settings, { ...read(settings), scanMs: 90000, evaluate: [{ env: 'MODEL_TOKEN', model: 'fake' }] })
  mkdirSync(join(home, '.config/bruma'), { recursive: true })
  writeFileSync(join(home, '.config/bruma/jev.env'), 'JEV_BASE_URL=https://model.invalid\nMODEL_TOKEN=dummy\n')
  const bin = join(home, '.local/bin'); mkdirSync(bin, { recursive: true })
  symlinkSync(process.execPath, join(bin, 'node'))
  writeFileSync(join(bin, 'instabox'), '#!/bin/sh\necho unexpected >> "$HOME/calls"; exit 1', { mode: 0o755 })
  git(dir, 'init', '--bare', '-q', origin)
  writeFileSync(join(dir, 'value.mjs'), 'export const value = 1\n')
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'chore: initial')
  const base = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'switch', '-qc', 'feat/e2e')
  writeFileSync(join(dir, 'value.mjs'), 'export const value = 2\n')
  git(dir, 'commit', '-qam', 'feat: bump value')
  const head = git(dir, 'rev-parse', 'HEAD')
  git(dir, 'push', '-q', origin, 'trunk', 'feat/e2e', 'feat/e2e:refs/pull/1/head')
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk')
  ok('project', 'register', dir, '--description', 'demo')
  save(join(dir, '.bruma/project.yml'), {
    description: 'demo',
    lanes: { confirm: ['value.mjs'] },
    ci: {
      local: ['test', 'eval'],
      stages: {
        test: ['test -z "$MODEL_TOKEN" && test ! -e .bruma/project.yml'],
        eval: ['node --test --test-reporter=junit .bruma/tests/*.mjs > "$OUT/eval.xml"'],
      },
      evaluate: { dir: '.bruma/tests', stage: 'eval', junit: 'eval.xml' },
    },
    cd: { merge: 'squash' },
  })
  ok('project', 'confirm', dir)
  // 安装 Hook，验证放行开 PR、拦截合并和直推
  mkdirSync(join(home, '.claude'), { recursive: true })
  ok('hooks', 'install')
  rmSync(join(home, 'calls'), { force: true })
  const guard = (command, code) => {
    const res = run([join(share, 'guard.mjs')], { tool_name: 'Bash', tool_input: { command }, cwd: dir })
    assert.equal(res.status, code, `${command}: ${res.stderr}`)
  }
  guard('gh pr create --fill', 0)
  guard('gh pr merge 1', 2)
  guard('git push origin HEAD:trunk', 2)

  // 用本机 JSON 文件模拟跨进程共享的 GitHub 状态、评论与合并结果
  const ghState = join(home, 'gh-state.json')
  save(ghState, { statuses: [], comments: [], merged: false, merges: 0 })
  const pr = { number: 1, title: 'feat: bump value', body: '应为 2', state: 'open', labels: [], head: { ref: 'feat/e2e', sha: head, repo: { full_name: 'example/demo' } }, base: { ref: 'trunk', sha: base } }
  appendFileSync(join(home, 'trap.cjs'), `
    const fs = require('node:fs'), root = process.env.HOME, stateFile = ${JSON.stringify(ghState)}
    const previous = cp.execFile
    const loadState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    const saveState = s => fs.writeFileSync(stateFile, JSON.stringify(s))
    cp.execFile = (cmd, args, ...rest) => {
      if (cmd === 'git' && args.some(x => ['fetch','ls-remote','push'].includes(x))) {
        if (args.includes('push') && !args.at(-1).endsWith(':refs/bruma/eval/1')) fail('push')
        args = args.map(x => x === 'origin' ? root + '/origin.git' : x)
      }
      if (cmd !== 'gh') return previous(cmd, args, ...rest)
      const send = value => rest.at(-1)(null, JSON.stringify(value), '')
      if (args[3] === 'graphql') return send({})
      const route = args[3].split('?')[0].slice('repos/example/demo'.length)
      const st = loadState()
      const currentPr = { ...${JSON.stringify(pr)}, state: st.merged ? 'closed' : 'open', merged: st.merged }
      if (args[5] === 'POST') {
        const fields = Object.fromEntries(args.slice(6).filter((_, i) => i % 2).map(f => [f.split('=')[0], f.slice(f.indexOf('=') + 1)]))
        if (route === '/issues/1/comments') { st.comments.push(fields); saveState(st); return send({}) }
        if (route === '/statuses/${head}') { st.statuses.unshift(fields); saveState(st); return send({}) }
        fail('write ' + route)
      }
      if (args[5] === 'PUT' && route === '/pulls/1/merge') {
        st.merged = true; st.merges++; saveState(st)
        return send({ merged: true, sha: '${'d'.repeat(40)}' })
      }
      const result = ({
        '': { full_name: 'example/demo', default_branch: 'trunk' },
        '/branches/trunk': { commit: { sha: '${base}' } },
        '/pulls': [],
        '/pulls/1': currentPr,
        '/commits/${head}/statuses': st.statuses,
        '/issues/1/comments': st.comments,
        '/commits/${base}': { sha: '${base}', files: [{ filename: 'value.mjs' }] },
        '/commits/${base}/statuses': [{ context: 'bruma/publish', state: 'success' }],
        '/commits/${base}/pulls': [],
      })[route]
      if (!result) fail('read ' + route)
      return send(result)
    }
    cp.execFile[require('node:util').promisify.custom] = previous[require('node:util').promisify.custom]
    require('node:module').syncBuiltinESMExports()
    global.fetch = async (url) => {
      if (url !== 'https://model.invalid/v1/chat/completions') fail('fetch ' + url)
      return { ok: true, json: async () => ({ choices: [{ message: { content: ${JSON.stringify(JSON.stringify({ files: [ciFile], cases: [ciItem], gaps: [] }))} } }] }) }
    }`)

  // 1. 启动 Worker（列表扫描返回 []），用 bruma ship 即时交接 PR #1 -> 评估通过，停在高风险路径确认
  const firstWorker = start([entry, '--settings', settings])
  await until(() => existsSync(health) && read(health).scan.status === 'ready')
  const shipped = ok('ship', 'example/demo#1', '--wait')
  assert.equal(shipped.task.state, 'manual')
  assert.match(shipped.task.reason, /value\.mjs/)
  assert.equal(read(ghState).merges, 0)

  // 2. 通过本机 bruma dispute 提交争议（零中台请求）-> 立即停在争议待裁决
  const disputed = ok('dispute', 'example/demo#1', '--head', head, '--eval-ref', 'refs/bruma/eval/1',
    '--test-id', `${ciFile.path}::value`, '--kind', 'acceptance', '--scenario', '取值', '--expect', '应为 2',
    '--failure', 'mismatch', '--evidence', '本机复核有效')
  assert.equal(disputed.task.state, 'manual')
  assert.match(disputed.task.reason, /争议/)
  const disputeId = disputed.task.decision.id
  assert.ok(disputeId)
  const pendingBefore = ok('pending')
  assert.equal(pendingBefore.pending.length, 1)
  assert.equal(pendingBefore.pending[0].decision.id, disputeId)

  // 3. 先拒绝争议 -> 保持 manual，不合并；再批准争议 -> 落盘并前进到高风险路径确认
  const rejected = ok('approve', disputeId, '--reject')
  assert.equal(rejected.task.state, 'manual')
  assert.equal(read(ghState).merges, 0)
  const approvedDispute = ok('approve', disputeId)
  assert.equal(approvedDispute.task.state, 'manual')
  assert.match(approvedDispute.task.reason, /value\.mjs/)
  assert.equal(read(ghState).merges, 0)
  const decisionsSaved = read(join(share, 'decisions.json'))
  assert.equal(decisionsSaved.version, 1)
  assert.equal(decisionsSaved.decisions.find(d => d.id === disputeId)?.choice, 'approve')

  // 4. 重启 Worker：已批准的争议从 decisions.json 恢复，未批准的高风险路径仍停在 manual，绝不自动合并
  firstWorker.kill('SIGTERM'); await firstWorker.done
  const secondWorker = start([entry, '--settings', settings])
  await until(() => existsSync(health) && read(health).scan.status === 'ready')
  const afterRestart = ok('ship', 'example/demo#1', '--wait')
  assert.equal(afterRestart.task.state, 'manual')
  assert.match(afterRestart.task.reason, /value\.mjs/)
  assert.equal(read(ghState).merges, 0)

  // 5. 按 owner/repo#PR 批准高风险路径 -> Worker 执行合并
  const merged = ok('approve', 'example/demo#1')
  assert.equal(merged.task.state, 'success', JSON.stringify(merged.task))
  assert.equal(read(ghState).merges, 1)
  secondWorker.kill('SIGTERM'); await secondWorker.done
  quiet()
})

test('配置批准记录损坏、格式非法时拒绝读取和改写', t => {
  const { settings } = projects(t), file = approvedConfigsFile(settings)
  const entry = { revision: 'a'.repeat(64), repo: 'example/demo', integration: 'ci' }
  for (const text of ['{', '{}', '{"version":1,"approved":[]}', JSON.stringify({ version: 1, approved: { '/demo': entry } })]) {
    writeFileSync(file, text)
    for (const op of [readApprovedConfig, approveProjectConfig, clearApprovedConfig]) {
      assert.throws(() => op(settings, '/demo', entry), /配置确认记录/)
      assert.equal(readFileSync(file, 'utf8'), text)
    }
  }
})

test('骨架可开发不可交付；补全、确认、改动、换仓库与注销均重验', { timeout: 30000 }, async t => {
  const { home, share, cli, settings, run, repo, git, ok, fail, list } = projects(t)
  const dir = repo('demo'), file = join(dir, '.bruma/project.yml'), approvals = approvedConfigsFile(settings)
  const guard = (command, reason) => {
    const result = run([join(share, 'guard.mjs')], { tool_name: 'Bash', tool_input: { command }, cwd: dir })
    assert.equal(result.status, reason ? 2 : 0, `${command}: ${result.stderr}`)
    if (reason) assert.match(result.stderr, reason)
  }
  mkdirSync(join(home, '.claude')); ok('hooks', 'install')
  fail(/未登记/, 'project', 'confirm', dir)
  const draft = ok('project', 'register', dir, '--description', 'demo', '--integration', 'full', '--draft')
  assert.equal(draft.intendedIntegration, 'full')
  assert.equal(draft.configState, 'draft'); assert.equal(draft.runnable, false)
  assert.equal(existsSync(approvals), false)
  const skeleton = readFileSync(file, 'utf8')
  for (const field of ['status: draft', 'critical:', 'test:', 'eval:', 'evaluate:', 'cd:']) assert.ok(skeleton.includes(field))
  assert.throws(() => localConfig(skeleton.replace(/^status: draft$/m, 'status: approved')), /status/)
  assert.match(run([cli, 'project', 'list']).stdout, /配置待补全（骨架）/)
  assert.deepEqual(list().problems, [])
  const admit = () => admission(read(settings), dir, settings)
  await assert.rejects(admit(), /补全/)
  fail(/补全/, 'project', 'confirm', dir); fail(/补全/, 'ship', 'example/demo#1')
  for (const cmd of ['git commit -m "feat: add test"', 'git push origin topic', 'gh pr create']) guard(cmd)
  for (const cmd of ['gh pr merge 1', 'git push origin HEAD:main']) guard(cmd, /只修改.*JUnit/)
  guard('bruma project confirm', /用户/); guard(`node ${cli} project confirm`, /用户/)
  const config = { description: 'demo', integration: 'full', lanes: { critical: ['src/**'], confirm: ['db/**'] },
    ci: { env: { SAMPLE: 'never-show' }, stages: { test: ['npm test'], eval: ['npm run evaluate'] }, check: ['test'] },
    cd: { merge: 'merge', publish: './publish.sh' } }
  save(file, config); fail(/ci.evaluate/, 'project', 'confirm', dir)
  config.ci.evaluate = { stage: 'eval', dir: 'tests', junit: 'eval.xml' }
  save(file, config)
  const pending = list().projects[0]
  assert.equal(pending.configState, 'pending-confirm'); assert.equal(pending.cdRunnable, false)
  assert.equal(pending.pendingSummary.evaluateJunit, '$OUT/eval.xml')
  assert.deepEqual(pending.pendingSummary.criticalPaths, ['src/**'])
  assert.deepEqual(pending.pendingSummary.confirmPaths, ['db/**'])
  assert.doesNotMatch(JSON.stringify(pending), /never-show/)
  assert.match(run([cli, 'project', 'list']).stdout, /配置待人工确认.*npm test.*eval.xml.*高风险路径 db\/\*\*.*publish.sh/)
  await assert.rejects(admit(), /人工确认/); fail(/人工确认/, 'ship', 'example/demo#1')
  guard('gh pr merge 1', /确认启用/); guard('git push origin HEAD:main', /确认启用/); guard('gh pr create')
  ok('worker', 'cicd', 'off'); guard('gh pr merge 1'); guard('bruma project confirm', /用户/); ok('worker', 'cicd', 'on')
  const approved = ok('project', 'confirm', dir)
  assert.equal(approved.configState, 'approved'); assert.ok(approved.runnable && approved.cdRunnable)
  assert.equal((await admit()).revision, approved.revision)
  assert.equal(statSync(approvals).mode & 0o777, 0o600)
  assert.equal(readApprovedConfig(settings, dir).revision, approved.revision)
  guard('gh pr merge 1', /bruma ship/)
  config.lanes.critical = []; save(file, config)
  await assert.rejects(admit(), /人工确认/); guard('gh pr merge 1', /确认启用/)
  assert.equal(ok('project', 'register', dir).configState, 'pending-confirm')
  git(dir, 'remote', 'set-url', 'origin', 'https://github.com/example/changed.git')
  await assert.rejects(admit(), /人工确认/)
  ok('project', 'unregister', dir)
  assert.equal(readApprovedConfig(settings, dir), undefined)
})
