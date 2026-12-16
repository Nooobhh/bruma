// scripts/deploy.sh：用 bash 真跑一遍，ssh、npm、node 换成假的（只记下被怎么调），本机的 rsync 照常复制到临时家目录。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { agentPath } from '../../mac/cli/app.mjs'

const SCRIPT = new URL('../../scripts/deploy.sh', import.meta.url).pathname
const COMMIT = 'abc1234def5678abc1234def5678abc1234def56'
const COPY = `
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
const args = process.argv.slice(2), skip = new Set()
for (let i = 0; i < args.length; i++) if (args[i] === '--exclude') skip.add(args[++i])
const [from, to] = args.filter((item, i) => !item.startsWith('-') && args[i - 1] !== '--exclude')
mkdirSync(to, { recursive: true })
for (const name of readdirSync(to)) if (!skip.has(name) && !existsSync(join(from, name))) rmSync(join(to, name), { recursive: true, force: true })
for (const name of readdirSync(from)) if (!skip.has(name)) cpSync(join(from, name), join(to, name), { recursive: true, verbatimSymlinks: true })
`

function fake(dir, name, body) {
  const file = join(dir, name)
  writeFileSync(file, `#!/bin/bash\necho "${name} $(echo "$*" | tr '\\n' ' ')" >> "$FAKE_LOG"\n${body}\n`)
  chmodSync(file, 0o755)
}

/** 一份合并后的代码、一个临时家目录（命令和技能软链到开发目录，deploy.env 写着中台在 hub-host、收件服务在 inbox-host）、一组假命令。
 * `hub`、`inbox`：中台、收件服务正在跑的版本，inbox 为 null 是那边还没装成服务；
 * `broken`：哪台的新版本起不来（/health 一直回原来的版本）。 */
function setup(hub, inbox = COMMIT, broken) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-'))
  const source = join(root, 'source'), home = join(root, 'home'), dev = join(root, 'dev'), bin = join(root, 'fakebin'), state = join(root, 'servers')
  for (const dir of [join(source, 'bin'), join(source, 'skills', 'boxci'), join(source, '.git'), join(home, '.local', 'bin'), join(home, '.claude', 'skills'), bin, state]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(state, 'hub-host'), hub)
  if (inbox !== null) writeFileSync(join(state, 'inbox-host'), inbox)
  writeFileSync(join(source, 'bin', 'bruma.mjs'), '')
  writeFileSync(join(source, 'skills', 'boxci', 'SKILL.md'), '')
  writeFileSync(join(source, 'package-lock.json'), '{}')
  writeFileSync(join(source, '.git', 'HEAD'), '')
  mkdirSync(join(home, '.config', 'bruma'), { recursive: true })
  writeFileSync(join(home, '.config', 'bruma', 'deploy.env'), 'BRUMA_HUB=hub-host\nBRUMA_HUB_DIR=/opt/bruma\nBRUMA_HUB_PREV=bruma.prev\nBRUMA_INBOX=inbox-host\nBRUMA_INBOX_DIR=bruma\n')
  symlinkSync(join(dev, 'bin', 'bruma.mjs'), join(home, '.local', 'bin', 'bruma'))
  symlinkSync(join(dev, 'skills', 'boxci'), join(home, '.claude', 'skills', 'boxci'))
  symlinkSync('/elsewhere/skills/other', join(home, '.claude', 'skills', 'other'))
  // 中台和收件服务那头只记下来，不真的执行。/health 回那台盘上的版本（文件是空的就不报），写 VERSION 就换（中台、收件服务每次现读它），
  // FAKE_BROKEN 那台不换；中台的 /health 还带 executor 文件里的执行方版本。FAKE_FAIL 那台重启失败；FAKE_NO_SERVICE 是没装成的服务，问有没有它回“没有”。
  // FAKE_DROP_AT：第几次 ssh 连不上（ssh 自己失败，退出码 255，那头什么都没做）。
  fake(bin, 'ssh', String.raw`file="$FAKE_STATE/$1"
n=$(( $(cat "$FAKE_STATE/.ssh" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAKE_STATE/.ssh"
[ "$n" = "$FAKE_DROP_AT" ] && exit 255
[ "$1" = "$FAKE_FAIL" ] && case "$*" in *"systemctl restart"*) exit 1 ;; esac
case "$*" in
  *"systemctl cat"*) systemctl() { [ "$2" != "$FAKE_NO_SERVICE" ]; }; eval "$2" ;;
  *health*) [ -f "$file" ] || exit 7; v=$(cat "$file"); e=$(cat "$FAKE_STATE/executor" 2>/dev/null); y=""; x=""
    [ -n "$v" ] && y=",\"version\":\"$v\""
    [ -n "$e" ] && x="{\"worker\":\"mac-1\",\"version\":\"$e\"}"
    echo "{\"ok\":true$y,\"executors\":[$x]}" ;;
  *VERSION*) [ "$1" = "$FAKE_BROKEN" ] || echo "$*" | sed -n 's/.*echo \([^ ]*\) > [^ ]*VERSION.*/\1/p' > "$file" ;;
esac`)
  // 本机的复制自己做（检查机器上不一定装了 rsync）：照 rsync -a --delete 的意思，排除的不复制也不删。
  writeFileSync(join(bin, 'copy.mjs'), COPY)
  fake(bin, 'rsync', `case "\${@: -1}" in *:*) ;; *) "${process.execPath}" "${join(bin, 'copy.mjs')}" "$@" ;; esac`)
  fake(bin, 'npm', 'mkdir -p node_modules')
  fake(bin, 'node', '')
  const log = join(root, 'calls.log')
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home, FAKE_LOG: log, FAKE_STATE: state, FAKE_BROKEN: broken ?? '', FAKE_NO_SERVICE: inbox === null ? 'bruma-inbox' : '',
    BRUMA_COMMIT: COMMIT, BRUMA_DEV: dev, BRUMA_POLL: '0' }
  return { root, source, home, dev, log, env, state, share: join(home, '.local', 'share', 'bruma') }
}
const calls = log => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => line.trim()) : []

test('发布：按 deploy.env 先收件服务、再中台，各自核对起来，再 Mac 发布目录、软链、hook；没装 Bruma.app 不替你装', () => {
  const s = setup(COMMIT)
  const result = spawnSync('bash', [SCRIPT], { cwd: s.source, env: s.env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const release = join(s.share, 'release')
  assert.equal(readFileSync(join(release, 'VERSION'), 'utf8').trim(), COMMIT)
  assert.ok(existsSync(join(release, 'bin', 'bruma.mjs')))
  assert.ok(!existsSync(join(release, '.git')), '.git 不进发布目录')
  assert.ok(existsSync(join(release, 'node_modules', '.bruma-lock')), '装过依赖并记下 package-lock')
  assert.equal(readlinkSync(join(s.home, '.local', 'bin', 'bruma')), join(release, 'bin', 'bruma.mjs'))
  assert.equal(readlinkSync(join(s.home, '.claude', 'skills', 'boxci')), join(release, 'skills', 'boxci'))
  assert.equal(readlinkSync(join(s.home, '.claude', 'skills', 'other')), '/elsewhere/skills/other', '别处的软链不动')
  assert.match(result.stdout, /没装 Bruma.app，执行方没换/)
  const where = line => line.startsWith('ssh inbox-host') ? 'inbox' : 'hub'
  const order = calls(s.log).map(line => line.startsWith('ssh') ? (line.includes('health') ? `${where(line)} health` : line.includes('restart') ? `${where(line)} restart`
      : line.includes('systemctl cat') ? `${where(line)} installed?` : `${where(line)} backup`)
    : line.startsWith('rsync') ? (line.includes('hub-host:') ? 'rsync hub' : line.includes('inbox-host:') ? 'rsync inbox' : 'rsync mac') : line.startsWith('node') ? line.split(' ').slice(2).join(' ') : line.split(' ')[0])
  // 这份代码不是 git 仓库，说不清线上的版本和这次差在哪，两边都重启。
  assert.deepEqual(order.filter((item, i) => item !== order[i - 1]), ['inbox health', 'inbox backup', 'rsync inbox', 'inbox installed?', 'inbox restart', 'inbox health',
    'hub health', 'hub backup', 'rsync hub', 'hub installed?', 'hub restart', 'hub health', 'rsync mac', 'npm', 'hooks install'])
  assert.ok(calls(s.log).some(line => line.startsWith('ssh inbox-host') && line.includes('cd bruma &&') && line.includes(`echo ${COMMIT} > VERSION`)), '收件服务写下版本')
  assert.ok(calls(s.log).some(line => line.startsWith('ssh hub-host') && line.includes('cd /opt/bruma &&') && line.includes(`echo ${COMMIT} > VERSION`)), '中台写下版本')

  // 再发一次：package-lock 没变就不重装依赖，上一版留在 release.prev。
  const again = spawnSync('bash', [SCRIPT], { cwd: s.source, env: s.env, encoding: 'utf8' })
  assert.equal(again.status, 0, again.stderr)
  assert.equal(calls(s.log).filter(line => line.startsWith('npm')).length, 1)
  assert.equal(readFileSync(join(s.share, 'release.prev', 'VERSION'), 'utf8').trim(), COMMIT)
})

test('中台没以这次的版本起来：换回上一版、失败退出，不碰 Mac', () => {
  const s = setup('0000000old', COMMIT, 'hub-host')
  const result = spawnSync('bash', [SCRIPT], { cwd: s.source, env: s.env, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /换回上一版/)
  assert.ok(calls(s.log).some(line => line.startsWith('ssh') && line.includes('rsync -a --delete bruma.prev/ /opt/bruma/') && line.includes('restart')))
  assert.ok(!existsSync(join(s.share, 'release')), '没动 Mac 的发布目录')
  assert.ok(!calls(s.log).some(line => line.startsWith('node')))
  assert.equal(readlinkSync(join(s.home, '.local', 'bin', 'bruma')), join(s.dev, 'bin', 'bruma.mjs'))
})

test('收件服务没以这次的版本起来：换回上一版、失败退出，不碰中台和 Mac', () => {
  const s = setup(COMMIT, '0000000old', 'inbox-host')
  const result = spawnSync('bash', [SCRIPT], { cwd: s.source, env: s.env, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /收件服务（inbox-host）60 秒内没以 abc1234 起来，换回上一版/)
  assert.ok(calls(s.log).some(line => line.startsWith('ssh inbox-host') && line.includes('rsync -a --delete bruma.prev/ bruma/') && line.includes('restart bruma-inbox')))
  assert.ok(!calls(s.log).some(line => line.includes('hub-host')), '没动中台')
  assert.ok(!existsSync(join(s.share, 'release')), '没动 Mac 的发布目录')
})

test('装了 Bruma.app：执行方交给 app install 当场换；换不上就换回上一版再换，发布失败', () => {
  const s = setup(COMMIT)
  mkdirSync(join(s.home, 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(agentPath(s.home), '')
  const result = spawnSync('bash', [SCRIPT], { cwd: s.source, env: s.env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  const release = join(s.share, 'release')
  assert.equal(calls(s.log).at(-1), `node ${release}/bin/bruma.mjs app install`)

  // 头一回 app install 失败（新构建的 Bruma.app、或执行方的新代码起不来）：发布目录换回上一版再换一次，发布失败
  const t = setup(COMMIT)
  mkdirSync(join(t.home, 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(agentPath(t.home), '')
  mkdirSync(join(t.share, 'release'), { recursive: true })
  writeFileSync(join(t.share, 'release', 'VERSION'), 'old\n')
  fake(join(t.root, 'fakebin'), 'node', 'case "$*" in *"app install"*) [ -f "$FAKE_LOG.app" ] && exit 0; touch "$FAKE_LOG.app"; exit 1 ;; esac')
  const failed = spawnSync('bash', [SCRIPT], { cwd: t.source, env: t.env, encoding: 'utf8' })
  assert.equal(failed.status, 1, failed.stderr + failed.stdout)
  assert.equal(calls(t.log).filter(line => line.endsWith('app install')).length, 2)
  assert.equal(readFileSync(join(t.share, 'release', 'VERSION'), 'utf8').trim(), 'old', '换回上一版')
})

test('那台还没装成服务（收件服务、中台都一样）：只同步代码、不重启不核对，照常往下发', () => {
  for (const [host, unit, dir] of [['inbox-host', 'bruma-inbox', 'bruma'], ['hub-host', 'bruma-hub', '/opt/bruma']]) {
    const s = setup(COMMIT)
    const result = spawnSync('bash', [SCRIPT], { cwd: s.source, env: { ...s.env, FAKE_NO_SERVICE: unit }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.match(result.stdout, new RegExp(`${host} 还没装 ${unit}（头一次在那台跑 deploy/server/setup.sh）`))
    assert.ok(calls(s.log).some(line => line.startsWith('rsync') && line.includes(`${host}:${dir}/`)))
    assert.ok(!calls(s.log).some(line => line.startsWith(`ssh ${host}`) && line.includes('restart')))
    assert.equal(calls(s.log).filter(line => line.startsWith(`ssh ${host}`) && line.includes('health')).length, 1, '只在发之前问过一次线上版本，不等它起来')
    assert.ok(existsSync(join(s.share, 'release', 'VERSION')))
  }
})

test('各角色放哪只认 deploy.env：没有它不发、什么都不动；收件服务写 none 就不碰它，中台没写说清楚', () => {
  const s = setup(COMMIT)
  rmSync(join(s.home, '.config', 'bruma', 'deploy.env'))
  const missing = spawnSync('bash', [SCRIPT], { cwd: s.source, env: s.env, encoding: 'utf8' })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /没有 .*deploy\.env：先写好中台、收件服务放哪台再发/)
  assert.deepEqual(calls(s.log), [], '不按默认猜、哪台都不连')
  assert.ok(!existsSync(join(s.share, 'release')))

  writeFileSync(join(s.home, '.config', 'bruma', 'deploy.env'), 'BRUMA_HUB=hub-host\nBRUMA_INBOX=none\n')
  const solo = spawnSync('bash', [SCRIPT], { cwd: s.source, env: s.env, encoding: 'utf8' })
  assert.equal(solo.status, 0, solo.stderr + solo.stdout)
  assert.match(solo.stdout, /不装收件服务/)
  assert.ok(!calls(s.log).some(line => line.includes('inbox-host') || line.includes('bruma-inbox')), '不碰收件服务')
  assert.ok(calls(s.log).some(line => line.startsWith('rsync') && line.includes('hub-host:bruma-hub/')), '中台目录没写就是家目录下的 bruma-hub')
  assert.ok(calls(s.log).some(line => line.startsWith('ssh hub-host') && line.includes('rsync -a --delete bruma-hub/ bruma-hub.prev/')), '上一版放 <目录>.prev')

  writeFileSync(join(s.home, '.config', 'bruma', 'deploy.env'), 'BRUMA_INBOX=none\n')
  const nohub = spawnSync('bash', [SCRIPT], { cwd: s.source, env: s.env, encoding: 'utf8' })
  assert.equal(nohub.status, 1)
  assert.match(nohub.stderr, /deploy\.env 要写 BRUMA_HUB/)
})

const pkg = version => JSON.stringify({ name: 'bruma', version, type: 'module' }, null, 2) + '\n'
const dep = (name, version) => [`node_modules/${name}`, { version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz` }]
/** `many`：再加这么多个依赖，diff 比管道的缓冲长（发布脚本读一半就停会误判）。 */
const lock = (version, yaml = '2.8.1', many = 0) => JSON.stringify({ name: 'bruma', version, lockfileVersion: 3, packages: { '': { name: 'bruma', version },
  ...Object.fromEntries([dep('yaml', yaml), ...Array.from({ length: many }, (_, i) => dep(`p${i}`, '1.0.0'))]) } }, null, 2) + '\n'
const BASE = { 'server/inbox/inbox.ts': '1', 'server/hub/hub.ts': '1', 'shared/notice.ts': '1', 'mac/executor/mac.ts': '1', 'bin/inbox.mjs': '1', 'bin/bruma.mjs': '1',
  'package.json': pkg('0.1.0'), 'package-lock.json': lock('0.1.0') }
/** 把这份代码做成真的 git 仓库：先提交一版（线上在跑的），照 `change` 改了再提交一版（这次发的），返回两个提交号。 */
function history(s, change) {
  rmSync(join(s.source, '.git'), { recursive: true })
  const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd: s.source, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
  const commit = files => { for (const [file, body] of Object.entries(files)) { mkdirSync(dirname(join(s.source, file)), { recursive: true }); writeFileSync(join(s.source, file), body) }
    git('add', '-A'); git('commit', '-qm', 'x'); return git('rev-parse', 'HEAD') }
  git('init', '-q')
  return { from: commit(BASE), to: commit(change) }
}
const BUMP = { 'package.json': pkg('0.2.0'), 'package-lock.json': lock('0.2.0') }

test('服务器上的服务只在它用到的代码变了才重启；没变的照样同步、换版本号、核对版本', () => {
  const cases = [
    ['只改了 Mac 侧、切了版本', { 'mac/executor/mac.ts': '2', ...BUMP }, { 'inbox-host': false, 'hub-host': false }],
    ['改了中台', { 'server/hub/hub.ts': '2' }, { 'inbox-host': false, 'hub-host': true }],
    ['改了两边共用的', { 'shared/notice.ts': '2' }, { 'inbox-host': false, 'hub-host': true }],
    ['改了命令行入口（中台也从它起）', { 'bin/bruma.mjs': '2' }, { 'inbox-host': false, 'hub-host': true }],
    ['改了收件服务（在 server/ 里，中台也算）', { 'server/inbox/inbox.ts': '2' }, { 'inbox-host': true, 'hub-host': true }],
    ['改了收件服务的入口', { 'bin/inbox.mjs': '2' }, { 'inbox-host': true, 'hub-host': false }],
    ['依赖换了版本', { 'package.json': pkg('0.2.0'), 'package-lock.json': lock('0.2.0', '2.9.0') }, { 'inbox-host': false, 'hub-host': true }],
    ['依赖大改', { 'package.json': pkg('0.2.0'), 'package-lock.json': lock('0.2.0', '2.8.1', 3000) }, { 'inbox-host': false, 'hub-host': true }],
    ['线上的版本本机 git 不认识', { 'mac/executor/mac.ts': '2' }, { 'inbox-host': true, 'hub-host': true }, 'feedfacefeedfacefeedfacefeedfacefeedface'],
    ['读不到线上的版本（服务没在跑）', { 'mac/executor/mac.ts': '2' }, { 'inbox-host': true, 'hub-host': true }, null],
  ]
  for (const [name, change, restart, running] of cases) {
    const s = setup(COMMIT)
    const { from, to } = history(s, change)
    for (const host of ['inbox-host', 'hub-host']) running === null ? rmSync(join(s.state, host)) : writeFileSync(join(s.state, host), running ?? from)
    const result = spawnSync('bash', [SCRIPT], { cwd: s.source, env: { ...s.env, BRUMA_COMMIT: to }, encoding: 'utf8' })
    assert.equal(result.status, 0, `${name}：${result.stderr}${result.stdout}`)
    const ssh = host => calls(s.log).filter(line => line.startsWith(`ssh ${host}`))
    const dir = { 'inbox-host': 'bruma', 'hub-host': '/opt/bruma' }
    for (const host of ['inbox-host', 'hub-host']) {
      assert.equal(ssh(host).some(line => line.includes('systemctl restart')), restart[host], `${name}：${host} ${restart[host] ? '要' : '不该'}重启`)
      assert.ok(ssh(host).some(line => line.includes(`echo ${to} >`) && line.includes('VERSION')), `${name}：${host} 换了版本号`)
      assert.ok(calls(s.log).some(line => line.startsWith('rsync') && line.includes(`${host}:${dir[host]}/`)), `${name}：${host} 同步了代码`)
      assert.match(ssh(host).at(-1), /health/, `${name}：${host} 最后核对了版本`)
      assert.ok(ssh(host).filter(line => line.includes('/health')).every(line => / -m \d+ /.test(line)), `${name}：${host} 问 /health 都有超时，服务卡住时发布不跟着卡住`)
    }
    assert.equal(ssh('hub-host').some(line => line.includes('install_deps')), restart['hub-host'], `${name}：不重启就不碰依赖`)
    assert.equal(readFileSync(join(s.share, 'release', 'VERSION'), 'utf8').trim(), to, `${name}：Mac 每次都发`)
  }
})

test('进程换成这次的代码之前，/health 不能报这次的版本：没重启成的，版本号不换，再发一次照样重启', () => {
  const cases = [
    ['收件服务重启没成', { FAKE_FAIL: 'inbox-host' }, 'inbox-host'],
    ['中台重启没成（装依赖失败、发布中途断了）', { FAKE_FAIL: 'hub-host' }, 'hub-host'],
  ]
  for (const [name, env, host] of cases) {
    const s = setup(COMMIT)
    const { from, to } = history(s, { 'server/inbox/inbox.ts': '2' })
    for (const each of ['inbox-host', 'hub-host']) writeFileSync(join(s.state, each), from)
    const first = spawnSync('bash', [SCRIPT], { cwd: s.source, env: { ...s.env, BRUMA_COMMIT: to, ...env }, encoding: 'utf8' })
    assert.notEqual(first.status, 0, `${name}：没换上就不能算发布成了`)
    assert.equal(readFileSync(join(s.state, host), 'utf8').trim(), from, `${name}：跑着的还是原来的代码，不能报新版本`)
    rmSync(s.log)
    const again = spawnSync('bash', [SCRIPT], { cwd: s.source, env: { ...s.env, BRUMA_COMMIT: to }, encoding: 'utf8' })
    assert.equal(again.status, 0, again.stderr + again.stdout)
    assert.ok(calls(s.log).some(line => line.startsWith(`ssh ${host}`) && line.includes('systemctl restart')), `${name}：再发一次照样重启`)
  }
})

test('ssh 断了不能当成回答：哪一次连不上，发布要么失败，要么两台都真换上了这次的代码', () => {
  // 收件服务、中台用到的代码都变了。先正常发一次数出要连几次 ssh，再挨个掐断其中一次。
  const count = () => { const s = setup(COMMIT); const { from, to } = history(s, { 'server/inbox/inbox.ts': '2' }); return { s, from, to } }
  const { s: base, from: baseFrom, to: baseTo } = count()
  for (const host of ['inbox-host', 'hub-host']) writeFileSync(join(base.state, host), baseFrom)
  assert.equal(spawnSync('bash', [SCRIPT], { cwd: base.source, env: { ...base.env, BRUMA_COMMIT: baseTo }, encoding: 'utf8' }).status, 0)
  const total = Number(readFileSync(join(base.state, '.ssh'), 'utf8'))
  for (let at = 1; at <= total; at++) {
    const { s, from, to } = count()
    for (const host of ['inbox-host', 'hub-host']) writeFileSync(join(s.state, host), from)
    const result = spawnSync('bash', [SCRIPT], { cwd: s.source, env: { ...s.env, BRUMA_COMMIT: to, FAKE_DROP_AT: String(at) }, encoding: 'utf8' })
    const dropped = calls(s.log).filter(line => line.startsWith('ssh '))[at - 1]
    if (result.status !== 0) continue
    for (const host of ['inbox-host', 'hub-host']) {
      const restarted = calls(s.log).some(line => line.startsWith(`ssh ${host}`) && line.includes('systemctl restart'))
      assert.ok(restarted && readFileSync(join(s.state, host), 'utf8').trim() === to, `第 ${at} 次 ssh（${dropped}）断了，发布却成了，${host} 还跑着原来的代码`)
    }
  }
})

test('只认中台自己报的版本：它没报时不拿执行方的，当读不到', () => {
  // 线上中台没报版本、执行方报的版本和这次的中台代码一样：照样重启，不能当成没变。
  const s = setup(COMMIT)
  const { from, to } = history(s, { 'mac/executor/mac.ts': '2' })
  writeFileSync(join(s.state, 'inbox-host'), from); writeFileSync(join(s.state, 'hub-host'), ''); writeFileSync(join(s.state, 'executor'), from)
  const result = spawnSync('bash', [SCRIPT], { cwd: s.source, env: { ...s.env, BRUMA_COMMIT: to }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.ok(calls(s.log).some(line => line.startsWith('ssh hub-host') && line.includes('systemctl restart bruma-hub')))
  // 中台起来后还是不报版本、执行方报的恰好是这次的：不算起来了，换回上一版。
  const t = setup(COMMIT, COMMIT, 'hub-host')
  const second = history(t, { 'server/hub/hub.ts': '2' })
  writeFileSync(join(t.state, 'inbox-host'), second.from); writeFileSync(join(t.state, 'hub-host'), ''); writeFileSync(join(t.state, 'executor'), second.to)
  const broken = spawnSync('bash', [SCRIPT], { cwd: t.source, env: { ...t.env, BRUMA_COMMIT: second.to }, encoding: 'utf8' })
  assert.equal(broken.status, 1, broken.stdout)
  assert.match(broken.stderr, /中台（hub-host）60 秒内没以 .* 起来，换回上一版/)
})

test('中台和收件服务放同一台：各用各的目录和上一版（共用的话收件服务换的版本号让中台当成自己已是新版、不重启）；配成共用就不发', () => {
  const s = setup(COMMIT)
  writeFileSync(join(s.state, 'box'), COMMIT)
  const roles = join(s.home, '.config', 'bruma', 'deploy.env')
  writeFileSync(roles, 'BRUMA_HUB=box\nBRUMA_INBOX=box\n')
  const result = spawnSync('bash', [SCRIPT], { cwd: s.source, env: s.env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  for (const dir of ['bruma-inbox', 'bruma-hub']) {
    assert.ok(calls(s.log).some(line => line.startsWith('rsync') && line.includes(`box:${dir}/`)), `默认各用各的目录：${dir}`)
    assert.ok(calls(s.log).some(line => line.startsWith('ssh box') && line.includes(`rsync -a --delete ${dir}/ ${dir}.prev/`)), `上一版也分开：${dir}.prev`)
  }
  for (const [config, shared] of [['BRUMA_HUB_DIR=bruma\nBRUMA_INBOX_DIR=bruma\n', 'bruma'], ['BRUMA_HUB_PREV=old\nBRUMA_INBOX_PREV=old\n', 'old'], ['BRUMA_HUB_DIR=x\nBRUMA_INBOX_PREV=x\n', 'x']]) {
    rmSync(s.log, { force: true })
    writeFileSync(roles, `BRUMA_HUB=box\nBRUMA_INBOX=box\n${config}`)
    const refused = spawnSync('bash', [SCRIPT], { cwd: s.source, env: s.env, encoding: 'utf8' })
    assert.equal(refused.status, 1, config)
    assert.match(refused.stderr, new RegExp(`中台和收件服务都在 box 上，不能共用 ${shared}`), config)
    assert.deepEqual(calls(s.log), [], `${config}：哪台都没连`)
  }
})
