// mac/cli/app.mjs：Bruma.app 装到本机的 LaunchAgent、Info.plist，以及决定要不要重新构建的源码指纹。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_LABEL, infoPlist, launchAgent, stamp, waitServiceStopped } from '../../mac/cli/app.mjs'

for (const [name, statuses, error] of [
  ['已卸载', [113]],
  ['等到延迟卸载', [0, 0, 113]],
  ['超时不算卸载', [0], /等待超时/],
  ['查询失败不算卸载', [5], /查询状态：5/],
]) {
  test(`等待停止：${name}`, async () => {
    const pending = [...statuses]
    const result = waitServiceStopped((command, target) => {
      assert.equal(command, 'print'); assert.equal(target, APP_LABEL)
      return { status: pending.shift() }
    }, APP_LABEL, { intervalMs: 1, timeoutMs: statuses.at(-1) === 0 ? 0 : 1000 })
    if (error) await assert.rejects(result, error)
    else await result
    assert.deepEqual(pending, [])
  })
}

test('LaunchAgent：登录就起，崩了拉起、自己退出（菜单里点退出）不拉起；路径里的特殊字符转义', () => {
  const plist = launchAgent({ program: '/Users/a&b/Applications/Bruma.app/Contents/MacOS/Bruma.app', log: '/tmp/app.log' })
  assert.match(plist, new RegExp(`<key>Label</key><string>${APP_LABEL}</string>`))
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/)
  assert.match(plist, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/)
  assert.match(plist, /\/Users\/a&amp;b\/Applications/)
  for (const [name, text] of [['launchAgent', plist], ['infoPlist', infoPlist()]]) {
    if (!existsSync('/usr/bin/plutil')) continue
    const file = join(mkdtempSync(join(tmpdir(), 'app-')), `${name}.plist`)
    writeFileSync(file, text)
    const lint = spawnSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' })
    assert.equal(lint.status, 0, `${name}：${lint.stdout}${lint.stderr}`)
  }
  assert.match(infoPlist(), /<key>LSUIElement<\/key><true\/>/, '只有菜单栏图标，没有 Dock 图标')
})

test('源码指纹：文件内容变了、多了文件都会变，原样不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'app-src-'))
  mkdirSync(join(dir, 'internal'))
  writeFileSync(join(dir, 'main.go'), 'package main')
  writeFileSync(join(dir, 'internal', 'a.go'), 'package a')
  const first = stamp(dir)
  assert.equal(stamp(dir), first)
  writeFileSync(join(dir, 'internal', 'a.go'), 'package a // changed')
  const changed = stamp(dir)
  assert.notEqual(changed, first)
  writeFileSync(join(dir, 'internal', 'b.go'), '')
  assert.notEqual(stamp(dir), changed)
})

const REPO = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '')
const NODE_MODULES = (() => {
  for (let dir = REPO; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules')
    if (existsSync(join(candidate, 'yaml'))) return candidate
    if (dirname(dir) === dir) throw new Error(`找不到含 yaml 的 node_modules（起自 ${REPO}）`)
  }
})()
const fake = (dir, name, body) => { writeFileSync(join(dir, name), `#!/bin/bash\necho "${name} $*" >> "$FAKE_LOG"\n${body}\n`); chmodSync(join(dir, name), 0o755) }
function cli(release, args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join(release, 'bin', 'bruma.mjs'), ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk }); child.stderr.on('data', chunk => { output += chunk })
    child.on('close', code => resolve({ code, output }))
  })
}
/** 中台的 /health 报 mac-1@mac 在线，版本看 state.version（state.after 次之后换成 state.next）；请求都记下。 */
async function fakeServer(state) {
  const server = createServer((request, response) => {
    state.requests.push(`${request.method} ${request.url}`)
    if (request.url === '/health' && state.next && state.requests.filter(line => line.endsWith('/health')).length > state.after) { state.version = state.next; state.next = undefined }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(request.url === '/health' ? { ok: true, executors: [{ worker: 'mac-1', host: 'mac', version: state.version }] } : { ok: true }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) }
}
/** 一个“在跑的 Bruma.app”：收到 SIGHUP 记一笔。 */
function fakeApp(hupFile) {
  return spawn(process.execPath, ['-e', `process.on('SIGHUP', () => require('fs').appendFileSync(${JSON.stringify(hupFile)}, 'hup\\n')); setInterval(() => {}, 1000)`])
}

test('health 缺少服务端字段时仍输出可解析的诊断信息', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'app-health-')))
  const release = join(home, 'release')
  mkdirSync(release)
  for (const dir of ['bin', 'mac', 'shared']) cpSync(join(REPO, dir), join(release, dir), { recursive: true })
  cpSync(join(REPO, 'package.json'), join(release, 'package.json'))
  symlinkSync(NODE_MODULES, join(release, 'node_modules'))
  mkdirSync(join(home, '.local/share/bruma'), { recursive: true })
  writeFileSync(join(home, '.local/share/bruma/executor.json'), JSON.stringify({ mode: 'hub', hub: 'placeholder' }))
  const server = createServer((request, response) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true })))
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(home, { recursive: true, force: true }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const result = await cli(release, ['health'], { HOME: home, BRUMA_URL: `http://127.0.0.1:${server.address().port}` })
  assert.equal(result.code, 0, result.output)
  assert.deepEqual(JSON.parse(result.output), { hub: null, executors: [] })
})

test('app install：算装好要见到这台执行方以这份代码的版本在线；在跑的发 SIGHUP、不改它的设置；新构建的自检过才换；remove 停掉了才算', async () => {
  // 发布目录用一份临时的副本：要写 VERSION
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'app-home-'))), release = join(home, 'release')
  for (const dir of ['bin', 'mac', 'shared']) cpSync(join(REPO, dir), join(release, dir), { recursive: true })
  cpSync(join(REPO, 'package.json'), join(release, 'package.json')); symlinkSync(NODE_MODULES, join(release, 'node_modules'))
  writeFileSync(join(release, 'VERSION'), 'v2\n')
  const bin = join(home, 'fakebin'), log = join(home, 'calls.log'), pidFile = join(home, 'app.pid'), loaded = join(home, 'loaded'), hup = join(home, 'hup')
  const share = join(home, '.local', 'share', 'bruma'), app = join(home, 'Applications', 'Bruma.app')
  const agent = join(home, 'Library', 'LaunchAgents', `${APP_LABEL}.plist`), stampFile = join(app, 'Contents', 'Resources', 'stamp')
  mkdirSync(bin); mkdirSync(share, { recursive: true })
  // 假的 go 构建出一个按 FAKE_CHECK 退出的“Bruma.app”（自检用它）；假的 launchctl 记着登记了没有
  fake(bin, 'go', 'while [ $# -gt 0 ]; do [ "$1" = -o ] && { printf \'#!/bin/sh\\nexit %s\\n\' "${FAKE_CHECK:-0}" > "$2"; chmod +x "$2"; }; shift; done')
  fake(bin, 'codesign', '')
  fake(bin, 'launchctl', `case "$1" in
  print) [ -f "${loaded}" ] || exit 113
    [ -z "$FAKE_ERROR" ] || exit 5
    [ ! -f "${home}/stopping" ] || rm -f "${loaded}"
    [ -f "${pidFile}" ] && printf '\\tpid = %s\\n' "$(cat "${pidFile}")"; exit 0 ;;
  bootstrap) touch "${loaded}" ;;
  bootout) touch "${home}/stopping" ;;
esac`)
  const state = { requests: [], version: 'v2' }, server = await fakeServer(state)
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log }
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
  const reset = () => { rmSync(log, { force: true }); rmSync(hup, { force: true }); state.requests.length = 0 }
  const running = []
  const run = () => {
    const menubar = fakeApp(hup); running.push(menubar); writeFileSync(pidFile, String(menubar.pid))
    writeFileSync(join(share, 'app-mode.json'), JSON.stringify({ pid: menubar.pid, mode: 'hub' }))
    return menubar
  }
  try {
    // 头一次（app remove 过、设置还在）：设置沿用上次装的，代码换成这份；构建、自检、写 LaunchAgent、交给 launchd 起
    writeFileSync(join(share, 'executor.json'), JSON.stringify({ repo: '/old', hub: server.url, worker: 'mac-1', host: 'mac', workRoot: '/w', log: '/l' }))
    const first = await cli(release, ['app', 'install'], env)
    assert.equal(first.code, 0, first.output)
    const settings = JSON.parse(readFileSync(join(share, 'executor.json'), 'utf8'))
    assert.equal(settings.repo, release); assert.equal(settings.workRoot, '/w'); assert.ok(existsSync(settings.node))
    assert.equal(readFileSync(stampFile, 'utf8'), stamp(join(release, 'mac', 'app')))
    const plist = readFileSync(join(app, 'Contents', 'Info.plist'), 'utf8')
    const icon = plist.match(/<key>CFBundleIconFile<\/key>\s*<string>([^<]+)<\/string>/)?.[1]
    assert.ok(icon, 'Info.plist 声明了应用图标')
    const resource = readFileSync(join(app, 'Contents', 'Resources', icon))
    assert.equal(resource.toString('ascii', 0, 4), 'icns')
    assert.equal(resource.readUInt32BE(4), resource.length)
    assert.ok(calls().some(line => line.startsWith('go build')), '构建了')
    assert.ok(calls().some(line => line.startsWith('launchctl bootstrap')) && existsSync(agent))

    // 在跑、设置没变（发布时）：不构建，发 SIGHUP；中台上还是原来的版本不算，等到这份代码的版本才算装好
    const menubar = run(); reset(); state.version = 'v1'; state.next = 'v2'; state.after = 2
    const again = await cli(release, ['app', 'install'], env)
    assert.equal(again.code, 0, again.output)
    assert.ok(!calls().some(line => line.startsWith('go ')), '没变不重建')
    assert.ok(existsSync(hup), '发了 SIGHUP')
    assert.ok(state.requests.filter(line => line.endsWith('/health')).length > 2, '原来那份代码在线不算装好')
    assert.ok(!calls().some(line => line.startsWith('launchctl kickstart')))

    // 规则：跑着的 Bruma.app 用的就是 executor.json 里的设置，install 在它跑着时不改。
    // 发布时 PATH 里先找到的是别的 node：不算设置变了，node 沿用上次的，照常发 SIGHUP，不重起 Bruma.app、不断手上的交付
    const executorJson = () => JSON.parse(readFileSync(join(share, 'executor.json'), 'utf8'))
    writeFileSync(join(bin, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`); chmodSync(join(bin, 'node'), 0o755)
    reset()
    const otherNode = await cli(release, ['app', 'install'], env)
    assert.equal(otherNode.code, 0, otherNode.output)
    assert.equal(executorJson().node, settings.node, 'node 沿用上次的')
    assert.ok(existsSync(hup) && !calls().some(line => line.startsWith('launchctl kickstart')), '不重起 Bruma.app')
    rmSync(join(bin, 'node'))

    // Bruma.app 在跑时要换设置：不写、不重起，让先 app remove（手上的活会断，由人定什么时候）；再跑一次也一样
    for (let round = 0; round < 2; round++) {
      reset()
      const changed = await cli(release, ['app', 'install', '--work-root', '/w2'], env)
      assert.equal(changed.code, 1, changed.output); assert.match(changed.output, /app remove/)
      assert.equal(executorJson().workRoot, '/w', '没写进去：跑着的 Bruma.app 用的还是原来的')
      assert.ok(!existsSync(hup) && !calls().some(line => line.startsWith('launchctl kickstart')), '没动在跑的 Bruma.app')
      assert.equal(menubar.exitCode, null)
    }

    // mac/app 变了、新构建的自检不过：什么都不换，也不动在跑的
    run(); reset(); writeFileSync(stampFile, 'old')
    const broken = await cli(release, ['app', 'install'], { ...env, FAKE_CHECK: '1' })
    assert.equal(broken.code, 1, broken.output)
    assert.equal(readFileSync(stampFile, 'utf8'), 'old', '没换上')
    assert.ok(!existsSync(hup))

    // 自检过了：换上、发 SIGHUP
    reset()
    const rebuilt = await cli(release, ['app', 'install'], env)
    assert.equal(rebuilt.code, 0, rebuilt.output)
    assert.ok(calls().some(line => line.startsWith('go build')))
    assert.equal(readFileSync(stampFile, 'utf8'), stamp(join(release, 'mac', 'app')))
    assert.ok(existsSync(hup))

    const unknown = await cli(release, ['app', 'remove'], { ...env, FAKE_ERROR: '1' })
    assert.equal(unknown.code, 1, unknown.output); assert.ok(existsSync(agent))
    // bootout 之后第一次 print 仍能查到，第二次才返回 113。
    const removed = await cli(release, ['app', 'remove'], env)
    assert.equal(removed.code, 0, removed.output); assert.ok(!existsSync(agent))
  } finally { for (const menubar of running) menubar.kill(); await server.close() }
})
