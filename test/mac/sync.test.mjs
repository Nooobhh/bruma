// 开发进度同步的 hook：哪些项目同步、一段话怎么留、记忆和主线什么时候带、落盘和补发；用临时家目录和真的临时 git 仓库，不碰你的配置。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { build, clip, flush, gatePatch, handBack, mainline, mask, memoryDir, projectOf, repoOf, rewake, sessionState, stopRecord } from '../../mac/hooks/sync.mjs'
import * as handoff from '../../mac/hooks/handoff.mjs'

const SYNC = new URL('../../mac/hooks/sync.mjs', import.meta.url).pathname

/**
 * 一个临时家目录：一个 origin 指向 myname 的 git 仓库 acme；`repo(name, null)` 建没有 origin 的仓库。
 * 设置（executor.json）里写着自己的账号是 myname、不算 side-work 下的。
 */
function home() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-sync-')))
  mkdirSync(join(dir, 'Project'), { recursive: true })
  mkdirSync(join(dir, '.local', 'share', 'bruma'), { recursive: true })
  writeFileSync(join(dir, '.local', 'share', 'bruma', 'executor.json'), JSON.stringify({ owners: ['myname'], exclude: ['side-work'] }))
  const repo = (name, origin = `https://github.com/myname/${basename(name)}.git`) => {
    const path = join(dir, 'Project', name)
    mkdirSync(path, { recursive: true })
    execFileSync('git', ['-C', path, 'init', '-q', '-b', 'main'])
    if (origin) execFileSync('git', ['-C', path, 'remote', 'add', 'origin', origin])
    execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
    return path
  }
  return { dir, repo, acme: repo('acme') }
}
const input = (event, cwd, extra = {}) => ({ hook_event_name: event, session_id: 's-1', cwd, transcript_path: '/x.jsonl', ...extra })

test('算不算开发项目：项目根下、origin 在设置的账号下的仓库才算，名字用相对路径；排除的目录一律不算', () => {
  const settings = { projects: '/home/x/Project', owners: ['myname'], exclude: ['side-work'] }
  const of = (root, origin = 'https://github.com/myname/x.git') => projectOf(root, settings, origin)?.name ?? null
  assert.deepEqual(projectOf('/home/x/Project/acme', settings, 'https://github.com/myname/acme.git'),
    { name: 'acme', path: '/home/x/Project/acme' })
  assert.equal(of('/home/x/Project/group/shop-bot'), 'group/shop-bot')
  assert.equal(of('/home/x/Project/acme', 'git@github.com:myname/acme.git'), 'acme', 'ssh 地址也认')
  assert.equal(of('/home/x/Project/acme', 'https://github.com/MyName/acme'), 'acme', '账号名不分大小写')
  assert.equal(of('/home/x/Project/tools/app', 'https://github.com/someone/tool.git'), null, '别人的仓库不算')
  assert.equal(of('/home/x/Project/scratch', null), null, '没有 origin 的不算')
  assert.equal(of('/home/x/Project/side-work/side-agent'), null, '工作侧不算')
  assert.equal(of('/home/x/Project/side-work'), null)
  assert.equal(of('/home/x/Project'), null)
  assert.equal(of('/home/x/other/repo'), null, '不在 ~/Project 下不算')
  assert.equal(of('/home/x/Project-old/repo'), null, '名字只是前缀相同的不算')
  assert.equal(projectOf('/home/x/Project/tool', { ...settings, owners: [] }, 'https://github.com/someone/tool.git')?.name, 'tool', '没写账号：GitHub 上的都算')
})

test('像密钥的字段遮掉，普通的话不动；过长的截掉并写明原长', () => {
  assert.equal(mask('用 sk-abcdefghijklmnop1234 调一下'), '用 [已遮盖] 调一下')
  assert.equal(mask('ghp_abcdefghijklmnopqrstuvwx 和 AKIAABCDEFGHIJKLMNOP'), '[已遮盖] 和 [已遮盖]')
  assert.equal(mask('API_KEY=abc123def456ghi'), 'API_KEY=[已遮盖]')
  assert.equal(mask('"password": "hunter2hunter2"'), '"password": "[已遮盖]"')
  assert.equal(mask('Authorization: Bearer abcdefghijklmnop.qrstuv'), 'Authorization: Bearer [已遮盖]')
  assert.equal(mask('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'), '[已遮盖]')
  const plain = '这一轮用了 11,248 个 token，把 token budget 调小；password 字段改名了'
  assert.equal(mask(plain), plain)
  assert.equal(clip('  短的  '), '短的')
  assert.equal(clip('字'.repeat(30), 10), `${'字'.repeat(10)}…（共 30 字）`)
})

test('ROADMAP 的当前主线：只取那一段；没有就是空', () => {
  assert.equal(mainline('# R\n## 当前主线\n0.3.0 — 远程开发\n\n- [ ] 同步\n\n## Backlog\n- P1 别的'), '0.3.0 — 远程开发\n\n- [ ] 同步')
  assert.equal(mainline('# R\n## Backlog\n- x'), '')
  assert.equal(mainline('## 当前主线\n最后一段'), '最后一段')
})

test('仓库和分支：worktree 算到主仓库头上，分支是 worktree 自己的；不在仓库里就是目录自己', () => {
  const { dir, acme } = home()
  assert.deepEqual(repoOf(acme), { root: acme, branch: 'main' })
  const tree = join(dir, 'work', 'abcd1234')
  execFileSync('git', ['-C', acme, 'worktree', 'add', '-q', '-b', 'bruma/abcd1234', tree])
  assert.deepEqual(repoOf(tree), { root: acme, branch: 'bruma/abcd1234' })
  assert.deepEqual(repoOf(dir), { root: dir, branch: '' })
})

test('一次触发变成一条记录：开发项目才有；你说的话和最后一条回复各带一段', () => {
  const { dir, repo, acme } = home()
  const options = { agent: 'claude', home: dir, now: () => '2026-11-17T01:00:00.000Z', known: {} }
  const prompt = build(input('UserPromptSubmit', acme, { prompt: '把 token=abcdefgh12345678 换掉' }), options)
  assert.deepEqual({ ...prompt, id: undefined }, { id: undefined, kind: 'prompt', at: '2026-11-17T01:00:00.000Z', host: 'mac', agent: 'claude', session: 's-1',
    project: 'acme', root: acme, cwd: acme, branch: 'main', text: '把 token=[已遮盖] 换掉' })
  assert.equal(build(input('Stop', acme, { last_assistant_message: '改好了' }), options).text, '改好了')
  const notice = build(input('UserPromptSubmit', acme, { prompt: '<task-notification>\n<task-id>b1</task-id>\n</task-notification>' }), options)
  assert.equal(notice.kind, 'prompt')
  assert.equal(notice.text, undefined, '系统塞进来的通知不是你说的话，不留')
  assert.equal(build(input('UserPromptSubmit', acme, { prompt: '<div> 这个标签怎么居中' }), options).text, '<div> 这个标签怎么居中')
  assert.equal(build(input('SessionEnd', acme, { reason: 'other' }), options).kind, 'end')
  assert.equal(build(input('PreToolUse', acme), options), null, '别的事件不管')
  assert.equal(build(input('Stop', repo('scratch', null)), options), null, '没有 origin 的仓库不同步')
  assert.equal(build(input('Stop', repo('fork', 'https://github.com/someone/fork.git')), options), null, '别人的仓库不同步')
  assert.equal(build(input('Stop', repo('side-work/side-agent')), options), null, '工作侧不同步，origin 指向 myname 也一样')
})

test('记忆和当前主线：第一次整份带上，没变不再带，改了或删了再带一次；你说话那一下不带', () => {
  const { dir, acme } = home()
  const memory = memoryDir(acme, dir)
  mkdirSync(memory, { recursive: true })
  writeFileSync(join(memory, 'MEMORY.md'), '- [决定](decisions.md)')
  writeFileSync(join(memory, 'decisions.md'), '合进 main 就发布')
  writeFileSync(join(memory, 'notes.txt'), '不是 md 的不带')
  writeFileSync(join(acme, 'ROADMAP.md'), '## 当前主线\n0.3.0 — 计费\n## Backlog\n')
  const known = {}
  const options = { agent: 'codex', home: dir, known }
  assert.equal(build(input('UserPromptSubmit', acme, { prompt: '开始' }), options).memory, undefined)
  const first = build(input('Stop', acme), options)
  assert.deepEqual(first.memory, { 'MEMORY.md': '- [决定](decisions.md)', 'decisions.md': '合进 main 就发布' })
  assert.equal(first.roadmap, '0.3.0 — 计费')
  const again = build(input('Stop', acme), options)
  assert.equal(again.memory, undefined)
  assert.equal(again.roadmap, undefined)
  rmSync(join(memory, 'decisions.md'))
  writeFileSync(join(acme, 'ROADMAP.md'), '## Backlog\n')
  const changed = build(input('SessionStart', acme, { source: 'resume' }), options)
  assert.deepEqual(changed.memory, { 'MEMORY.md': '- [决定](decisions.md)' }, '删掉的文件不再出现在快照里')
  assert.equal(changed.roadmap, '', '主线没了报空')
})

test('补发：按先后一批批发，发成才删；中台连不上或不认就原样留着', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-spool-'))
  for (const [name, id] of [['1700000000002-b.json', 'b'], ['1700000000001-a.json', 'a'], ['1700000000003-c.json', 'c']]) writeFileSync(join(dir, name), JSON.stringify({ id }))
  writeFileSync(join(dir, '1700000000000-broken.json'), '{ 写坏了')
  const down = async () => { throw new Error('ECONNREFUSED') }
  await assert.rejects(flush({ dir, home: dir, send: down }))
  assert.equal(readdirSync(dir).length, 4)
  await assert.rejects(flush({ dir, home: dir, send: async () => ({ ok: false, status: 404 }) }), /HTTP 404/)
  assert.equal(readdirSync(dir).length, 4, '中台还是旧版本（没有这个接口）时也留着')
  const batches = []
  const sent = await flush({ dir, home: dir, hub: 'http://hub', batch: 3, send: async (url, init) => { batches.push([url, JSON.parse(init.body).events.map(event => event.id)]); return { ok: true, status: 200 } } })
  assert.equal(sent, 3)
  assert.deepEqual(batches, [['http://hub/sync', ['a', 'b']], ['http://hub/sync', ['c']]])
  assert.deepEqual(readdirSync(dir), [], '写坏的那条也清掉，不然每次都卡在它上面')
})

/** 真的当 hook 跑一次：把一份 hook 数据从标准输入喂给脚本。 */
const run = (home, agent, payload, env = {}) => spawnSync(process.execPath, [SYNC, agent], { input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, HOME: home, ...env } })
/** 暂存着的记录。补发的进程可能正在删发成的：列出来以后已经删掉的不算。 */
const spooled = home => {
  const dir = join(home, '.local/share/bruma/sync-spool')
  return existsSync(dir) ? readdirSync(dir).sort().flatMap(name => {
    try { return [JSON.parse(readFileSync(join(dir, name), 'utf8'))] } catch (error) { if (error.code === 'ENOENT') return []; throw error }
  }) : []
}
const until = async check => { for (let waited = 0; waited < 5000; waited += 50) { if (await check()) return true; await new Promise(resolve => setTimeout(resolve, 50)) } return false }

test('当 hook 跑：不往标准输出写一个字；中台连不上时记录留在磁盘上，连上后一并补发', async () => {
  const { dir, acme } = home()
  const offline = { BRUMA_URL: 'http://127.0.0.1:1' }
  const first = run(dir, 'claude', input('UserPromptSubmit', acme, { prompt: '加个接口' }), offline)
  assert.equal(first.status, 0)
  assert.equal(first.stdout, '')
  assert.equal(first.stderr, '')
  assert.equal(run(dir, 'claude', input('Stop', acme, { last_assistant_message: '加好了' }), offline).status, 0)
  assert.ok(await until(() => existsSync(join(dir, '.local/share/bruma/sync.log'))), '发不出去记进日志')
  assert.deepEqual(spooled(dir).map(event => [event.kind, event.agent, event.project, event.text]), [['prompt', 'claude', 'acme', '加个接口'], ['stop', 'claude', 'acme', '加好了']])

  const got = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', chunk => { raw += chunk })
    request.on('end', () => { got.push(...JSON.parse(raw).events); response.writeHead(200).end('{}') })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const online = { BRUMA_URL: `http://127.0.0.1:${server.address().port}/` }
    assert.equal(run(dir, 'codex', input('SessionEnd', acme, { reason: 'exit' }), online).status, 0)
    assert.ok(await until(() => got.length === 3), `中台收到 ${got.length} 条`)
    assert.deepEqual(got.map(event => event.kind), ['prompt', 'stop', 'end'])
    assert.ok(await until(() => spooled(dir).length === 0), '发成的从磁盘上删掉')
  } finally { server.close() }
})

test('当 hook 跑：设了 BRUMA_SYNC=off、给的数据不对、不是开发项目，都悄悄什么也不做', () => {
  const { dir, repo, acme } = home()
  assert.equal(run(dir, 'claude', input('Stop', acme), { BRUMA_SYNC: 'off' }).status, 0)
  assert.equal(run(dir, 'claude', input('Stop', repo('scratch', null))).status, 0)
  const broken = spawnSync(process.execPath, [SYNC, 'claude'], { input: '{ 不是 JSON', encoding: 'utf8', env: { ...process.env, HOME: dir } })
  assert.equal(broken.status, 0)
  assert.equal(broken.stdout + broken.stderr, '')
  assert.deepEqual(spooled(dir), [])
})

const returned = (session, extra = {}) => ({ repo: 'owner/app', number: 4, url: 'https://github.com/owner/app/pull/4', title: '改文档', branch: 'feat/x', stage: 'review',
  detail: '1. CHANGELOG.md:42 别点名上游', at: '2026-11-19T04:00:00Z', route: 'hook',
  owner: { repo: 'owner/app', branch: 'feat/x', agent: 'claude', session, cwd: '/p/app', host: 'mac', at: '2026-11-19T03:00:00Z' }, ...extra })

test('打回的意见交回开 PR 的会话：你说话时附上；一轮做完时不拦（交给等待进程）；只交一次，别的会话不交', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-handoff-'))
  handoff.saveReturn(returned('s-1'), dir)
  const said = JSON.parse(handBack(input('UserPromptSubmit', '/p/app', { prompt: '接着查路由' }), 'claude', handoff, dir))
  assert.equal(said.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
  assert.match(said.hookSpecificOutput.additionalContext, /不是用户刚说的话/)
  assert.match(said.hookSpecificOutput.additionalContext, /PR https:\/\/github\.com\/owner\/app\/pull\/4（owner\/app，分支 feat\/x）审查没过/)
  assert.match(said.hookSpecificOutput.additionalContext, /CHANGELOG\.md:42 别点名上游/)
  assert.match(said.hookSpecificOutput.additionalContext, /到 \/p\/app 的 feat\/x 分支上修/)
  assert.equal(handoff.loadReturn('owner/app', 4, dir).told.via, 'hook')
  assert.equal(handBack(input('UserPromptSubmit', '/p/app'), 'claude', handoff, dir), '', '交过一次不再交')

  handoff.saveReturn(returned('s-1', { number: 5 }), dir)
  assert.equal(handBack({ ...input('UserPromptSubmit', '/p/app'), session_id: 's-2' }, 'claude', handoff, dir), '', '别的会话不交')
  assert.equal(handBack(input('UserPromptSubmit', '/p/app'), 'codex', handoff, dir), '', 'Codex 的 hook 没验证过，不交')
  assert.equal(handBack(input('Stop', '/p/app'), 'claude', handoff, dir), '', '一轮做完时由等待进程交，这里不拦')
  assert.equal(handBack(input('UserPromptSubmit', '/p/app'), 'claude', handoff, dir) !== '', true)

  handoff.saveReturn(returned('s-1', { number: 6, route: 'resume' }), dir)
  assert.equal(handBack(input('UserPromptSubmit', '/p/app'), 'claude', handoff, dir), '', '改在 herdr 里续上的由执行方直接发，hook 不再交')
})

test('打回只在接下来一定会跑一轮时才算交到：会话开始（含空闲时压缩完）、停下、结束都不交、不记已交，留给等待进程和执行方', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-handoff-'))
  handoff.saveReturn(returned('s-1'), dir)
  // 空闲时压缩完会触发 SessionStart（compact），之后没人开口就不会有下一轮：在这里交了，意见就躺在上下文里没人修。
  const noTurn = [...['startup', 'resume', 'clear', 'compact'].map(source => input('SessionStart', '/p/app', { source })), input('Stop', '/p/app'), input('SessionEnd', '/p/app')]
  for (const event of noTurn) {
    assert.equal(handBack(event, 'claude', handoff, dir), '', `${event.hook_event_name}${event.source ? `（${event.source}）` : ''} 不交`)
    assert.equal(handoff.loadReturn('owner/app', 4, dir).told, undefined, `${event.hook_event_name}${event.source ? `（${event.source}）` : ''} 不记已交`)
  }
  assert.equal(handoff.waitingFor('s-1', dir).length, 1)
  assert.notEqual(handBack(input('UserPromptSubmit', '/p/app', { prompt: '接着做' }), 'claude', handoff, dir), '', '你开口就有一轮：这时交')
  assert.equal(handoff.loadReturn('owner/app', 4, dir).told.via, 'hook')
})

test('当 hook 跑：有打回等着交给这个会话时才写标准输出，其余时候照旧一个字不写', () => {
  const { dir, acme } = home()
  const offline = { BRUMA_URL: 'http://127.0.0.1:1' }
  handoff.saveReturn(returned('s-1'), handoff.handoffDir(dir))
  const first = run(dir, 'claude', input('UserPromptSubmit', acme, { prompt: '接着做' }), offline)
  assert.equal(first.status, 0)
  assert.match(JSON.parse(first.stdout).hookSpecificOutput.additionalContext, /审查没过/)
  assert.equal(run(dir, 'claude', input('UserPromptSubmit', acme, { prompt: '再说一句' }), offline).stdout, '')
  assert.equal(spooled(dir).length, 2, '同步照常记')
})

/** 等打回用的假时钟：sleep 只拨表；`then[n]` 在第 n 次 sleep 时做点什么；会话状态按 `states` 依次给。 */
function waiter({ states = ['idle'], at = Date.parse('2026-11-19T04:00:00Z'), then = {}, token = 'w-1' } = {}) {
  const clock = { now: at, slept: 0, asked: 0, written: [], logged: [] }
  const deps = {
    now: () => clock.now,
    sleep: async ms => { clock.now += ms; clock.slept += 1; then[clock.slept]?.() },
    state: async () => states[Math.min(clock.asked++, states.length - 1)],
    write: text => { clock.written.push(text) },
    log: line => { clock.logged.push(line) },
    token,
  }
  return { clock, deps }
}
const pushed = (dir, session, at) => handoff.notePush({ repo: 'owner/app', branch: 'feat/x', agent: 'claude', session, cwd: '/p/app', host: 'mac', at }, dir)
const stop = input('Stop', '/p/app')

test('交给修复会话的话：修意见说的那条规则、不只修它举的例子；无关的不动、不加规则之外的防护；不该修的停下问用户', () => {
  const text = handoff.handoffText(returned('s-1'), '/repos/app')
  assert.match(text, /不只是它举的那个例子/)
  assert.match(text, /所有会被违反的地方一起改/)
  assert.match(text, /不加这条规则之外的防护/)
  assert.match(text, /停下来问用户/)
  assert.doesNotMatch(text, /只改被指出的那一处/)
})

test('等打回：这个会话没推过接入交付的分支、最后一次推送超过 2 小时、不是 Claude Code，马上退出，不留记号', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-handoff-'))
  const { clock, deps } = waiter()
  assert.equal(await rewake(stop, 'claude', handoff, dir, deps), 0)
  pushed(dir, 's-1', '2026-11-19T01:59:00Z')
  assert.equal(await rewake(stop, 'claude', handoff, dir, deps), 0)
  pushed(dir, 's-1', '2026-11-19T03:59:00Z')
  assert.equal(await rewake(stop, 'codex', handoff, dir, deps), 0)
  assert.equal(clock.slept, 0)
  assert.equal(handoff.waiterOf('s-1', dir), undefined)
})

test('等打回：打回到了、会话空着，记成已交、意见写出去、返回 2 叫醒它；只交一次，别的会话的不交', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-handoff-'))
  pushed(dir, 's-1', '2026-11-19T03:30:00Z')
  handoff.saveReturn(returned('s-2', { number: 3 }), dir)
  const { clock, deps } = waiter({ then: { 2: () => handoff.saveReturn(returned('s-1'), dir) } })
  assert.equal(await rewake(stop, 'claude', handoff, dir, deps), 2)
  assert.equal(clock.slept, 2)
  assert.equal(clock.written.length, 1)
  assert.match(clock.written[0], /^bruma 交付转来的：你开的 PR https:\/\/github\.com\/owner\/app\/pull\/4（owner\/app，分支 feat\/x）审查没过/)
  assert.match(clock.written[0], /直接动手、不用等他确认/)
  assert.equal(handoff.loadReturn('owner/app', 4, dir).told.via, 'rewake')
  assert.equal(handoff.loadReturn('owner/app', 3, dir).told, undefined, '别的会话的不交')
  assert.equal(handoff.waiterOf('s-1', dir), undefined, '退出时收掉自己的记号')
  // 被叫醒的那一轮做完又起一个：交过的不再交，不会一遍遍叫醒它。
  const again = waiter({ at: clock.now })
  assert.equal(await rewake(stop, 'claude', handoff, dir, again.deps), 0)
  assert.deepEqual(again.clock.written, [])
})

test('等打回只管停下到你下一次开口之间：这时会话报忙（停着、挂着后台 shell）也交；你开口了它就退，这一轮做完再起的那个接着等', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-handoff-'))
  pushed(dir, 's-1', '2026-11-19T03:30:00Z')
  handoff.saveReturn(returned('s-1'), dir)
  // 停着但挂着后台 shell 时 claude agents 报 busy；等后台任务跑完再交，可能一等几小时（12-07 2aee69f9 等了 55 分钟）。
  const shell = waiter({ states: ['busy'] })
  assert.equal(await rewake(stop, 'claude', handoff, dir, shell.deps), 2)
  assert.equal(shell.clock.slept, 0)
  assert.equal(handoff.loadReturn('owner/app', 4, dir).told.via, 'rewake')
  // 你开口：新的一轮开始，上一轮停下时起的等待进程到此为止；这一轮里到的打回，留给这一轮做完再起的那个交。
  const old = waiter({ then: { 1: () => { handBack(input('UserPromptSubmit', '/p/app', { prompt: '接着做' }), 'claude', handoff, dir); handoff.saveReturn(returned('s-1', { number: 5 }), dir) } } })
  assert.equal(await rewake(stop, 'claude', handoff, dir, old.deps), 0)
  assert.equal(old.clock.slept, 1)
  assert.equal(handoff.loadReturn('owner/app', 5, dir).told, undefined)
  const next = waiter({ at: old.clock.now })
  assert.equal(await rewake(stop, 'claude', handoff, dir, next.deps), 2)
  assert.equal(handoff.loadReturn('owner/app', 5, dir).told.via, 'rewake')
})

test('等打回：会话不在跑了（桌面端暂停了、关了）就不交，留给执行方', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-handoff-'))
  pushed(dir, 's-1', '2026-11-19T03:30:00Z')
  handoff.saveReturn(returned('s-1', { number: 5 }), dir)
  const gone = waiter({ states: ['gone'] })
  assert.equal(await rewake(stop, 'claude', handoff, dir, gone.deps), 0)
  assert.equal(gone.clock.slept, 0, '会话不在了就退，不空等')
  assert.equal(handoff.loadReturn('owner/app', 5, dir).told, undefined)
  assert.deepEqual(gone.clock.written, [])
})

test('等打回：一个会话只留最新的等待进程；从最后一次推送算最多等 2 小时，每推一次重新算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-handoff-'))
  pushed(dir, 's-1', '2026-11-19T04:00:00Z')
  const old = waiter({ then: { 3: () => handoff.claimWaiter('s-1', 'w-2', dir) } })
  assert.equal(await rewake(stop, 'claude', handoff, dir, old.deps), 0)
  assert.equal(old.clock.slept, 3)
  assert.equal(handoff.waiterOf('s-1', dir), 'w-2', '被顶掉的不动新的记号')
  const late = waiter({ at: Date.parse('2026-11-19T05:00:00Z') })
  assert.equal(await rewake(stop, 'claude', handoff, dir, late.deps), 0)
  assert.equal(new Date(late.clock.now).toISOString(), '2026-11-19T06:00:00.000Z')
  pushed(dir, 's-1', '2026-11-19T05:30:00Z')
  const renewed = waiter({ at: Date.parse('2026-11-19T06:00:00Z') })
  assert.equal(await rewake(stop, 'claude', handoff, dir, renewed.deps), 0)
  assert.equal(new Date(renewed.clock.now).toISOString(), '2026-11-19T07:30:00.000Z')
})

test('等打回记进 sync.log：看到打回时查到的会话状态和怎么办的、等满 2 小时各记一行；没等到打回就被顶掉是常事，不记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-handoff-'))
  pushed(dir, 's-1', '2026-11-19T03:30:00Z')
  const quiet = waiter({ then: { 2: () => handoff.claimWaiter('s-1', 'w-2', dir) } })
  assert.equal(await rewake(stop, 'claude', handoff, dir, quiet.deps), 0)
  assert.deepEqual(quiet.clock.logged, [])

  handoff.saveReturn(returned('s-1'), dir)
  const woke = waiter({ states: ['busy'] })
  assert.equal(await rewake(stop, 'claude', handoff, dir, woke.deps), 2)
  assert.deepEqual(woke.clock.logged, ['等打回 s-1：有打回等着，会话 busy，交了、叫醒它'])

  handoff.saveReturn(returned('s-1', { number: 5 }), dir)
  const gone = waiter({ states: ['gone'] })
  assert.equal(await rewake(stop, 'claude', handoff, dir, gone.deps), 0)
  assert.deepEqual(gone.clock.logged, ['等打回 s-1：有打回等着，会话 gone，不交、留给执行方'])

  handoff.dropReturn('owner/app', 5, dir)
  const late = waiter({ at: Date.parse('2026-11-19T05:29:00Z') })
  assert.equal(await rewake(stop, 'claude', handoff, dir, late.deps), 0)
  assert.deepEqual(late.clock.logged, ['等打回 s-1：离最后一次推送满 2 小时，不等了'])
})

test('会话在不在跑：在 claude agents --json 里找；PATH 里没有 claude 就用 ~/.local/bin 下的；查不了按在忙算', () => {
  const list = JSON.stringify([{ sessionId: 's-1', status: 'idle' }, { sessionId: 's-2', status: 'busy' }])
  const missing = () => ({ error: Object.assign(new Error('没有'), { code: 'ENOENT' }) })
  const calls = []
  assert.equal(sessionState('s-1', '/h', command => { calls.push(command); return command === 'claude' ? missing() : { status: 0, stdout: list } }), 'idle')
  assert.deepEqual(calls, ['claude', '/h/.local/bin/claude'])
  const listed = () => ({ status: 0, stdout: list })
  assert.equal(sessionState('s-2', '/h', listed), 'busy')
  assert.equal(sessionState('s-3', '/h', listed), 'gone')
  assert.equal(sessionState('s-1', '/h', () => ({ status: 1, stdout: '' })), 'busy')
  assert.equal(sessionState('s-1', '/h', missing), 'busy')
})

test('当 hook 跑（--wait）：有打回等着、会话空着，意见写到标准错误、退出码 2；没推过分支的马上退出，一个字不写', () => {
  const { dir, acme } = home()
  // 假的 claude 命令：说 s-1 正空着。测试绝不调真的 claude。
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho '[{"sessionId":"s-1","status":"idle"}]'\n`, { mode: 0o755 })
  const wait = payload => spawnSync(process.execPath, [SYNC, 'claude', '--wait'], { input: JSON.stringify(payload), encoding: 'utf8',
    env: { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}`, BRUMA_URL: 'http://127.0.0.1:1' } })
  const quiet = wait(input('Stop', acme))
  assert.equal(quiet.status, 0)
  assert.equal(quiet.stdout + quiet.stderr, '')
  const at = handoff.handoffDir(dir)
  pushed(at, 's-1', new Date().toISOString())
  handoff.saveReturn(returned('s-1'), at)
  const woke = wait(input('Stop', acme))
  assert.equal(woke.status, 2, woke.stderr)
  assert.equal(woke.stdout, '')
  assert.match(woke.stderr, /^bruma 交付转来的：你开的 PR https:\/\/github\.com\/owner\/app\/pull\/4/)
  assert.equal(handoff.loadReturn('owner/app', 4, at).told.via, 'rewake')
  assert.deepEqual(spooled(dir), [], '等打回的不记同步，同步由同一事件上的另一条 hook 记')
})

test('当 hook 跑（--wait）：等打回进程被结束（SIGTERM、SIGHUP）时在 sync.log 记一行，退出码照旧 0', async () => {
  const { dir, acme } = home()
  const at = handoff.handoffDir(dir)
  pushed(at, 's-1', new Date().toISOString())
  for (const signal of ['SIGTERM', 'SIGHUP']) {
    const child = spawn(process.execPath, [SYNC, 'claude', '--wait'], { env: { ...process.env, HOME: dir, BRUMA_URL: 'http://127.0.0.1:1' } })
    child.stdin.end(JSON.stringify(input('Stop', acme)))
    const exited = new Promise(resolve => child.on('exit', code => resolve(code)))
    // 等它写下自己的记号、进了等待，再结束它。
    const before = handoff.waiterOf('s-1', at)
    for (let waited = 0; handoff.waiterOf('s-1', at) === before && waited < 10_000; waited += 50) await new Promise(resolve => setTimeout(resolve, 50))
    child.kill(signal)
    assert.equal(await exited, 0)
    assert.match(readFileSync(join(dir, '.local', 'share', 'bruma', 'sync.log'), 'utf8'), new RegExp(`等打回 s-1：被结束（${signal}）`))
  }
})

test('herdr 里的会话一轮停下：记下它最后说的话给执行方转给派活方；不在 herdr 里、不是停下、没说话的不记', () => {
  const stop = { hook_event_name: 'Stop', session_id: 's-1', last_assistant_message: '  S3 修好了，已开 PR。\n\n需要你定：要不要也改写 response.failed  ' }
  assert.deepEqual(stopRecord(stop, { HC_TERMINAL_ID: 't3x' }, 'T'), { worker: 't3x', text: 'S3 修好了，已开 PR。\n\n需要你定：要不要也改写 response.failed', at: 'T', session: 's-1' })
  assert.equal(stopRecord(stop, {}), null)
  assert.equal(stopRecord({ ...stop, hook_event_name: 'UserPromptSubmit' }, { HC_TERMINAL_ID: 't3x' }), null)
  assert.equal(stopRecord({ ...stop, last_assistant_message: ' ' }, { HC_TERMINAL_ID: 't3x' }), null)
})

test('能不能提交：停下记停下的时间；收到以“提交”开头的话记点头的时间；任务里写着“等提交”的不算；不在 herdr 里不记', () => {
  const env = { HC_TERMINAL_ID: 't3x' }
  assert.deepEqual(gatePatch({ hook_event_name: 'Stop' }, env, 'T'), { stoppedAt: 'T' })
  assert.deepEqual(gatePatch({ hook_event_name: 'UserPromptSubmit', prompt: '  提交：response.failed 不改，按推荐改完再 ship' }, env, 'T'), { approvedAt: 'T' })
  assert.equal(gatePatch({ hook_event_name: 'UserPromptSubmit', prompt: '分叉：流内报错（S3）\n改完停下等「提交」' }, env), null)
  assert.equal(gatePatch({ hook_event_name: 'Stop' }, {}), null)
})

test('能不能提交：转来的话剥掉包装再看开头（看板、hc 转来的“提交”放行，任务正文里提到“提交”不算）', () => {
  const env = { HC_TERMINAL_ID: 't3q' }
  const said = prompt => gatePatch({ hook_event_name: 'UserPromptSubmit', prompt }, env, 'T')
  // 实测原文的开头：alma board send 经粘贴送进来，Claude Code 包成 pasted_content，Alma 在后面附了看板说明
  assert.deepEqual(said('\n\n<pasted_content id="7a06">\n提交\n\n---\n[Board context] Card c_a9h5u7 "分叉：计费按上游名认模型（S1）" on the board "0.3.x bug 修复" (b_psrits) is back in In progress (doing)…\n</pasted_content id="7a06">\n'), { approvedAt: 'T' })
  // 实测原文的开头：hc send 在它干活时插进来，包着 hc 标签
  assert.deepEqual(said('<hc from="t3p">提交：选 A。这个 PR 只上计费修复，拿掉模型广场的改动…</hc>'), { approvedAt: 'T' })
  assert.deepEqual(said('\n\n<pasted_content id="7a06">\n<hc from="t3p">提交：选 A</hc>\n</pasted_content id="7a06">\n'), { approvedAt: 'T' })
  // 实测原文的开头：看板派的卡片任务，正文里写着“不用等「提交」”
  assert.equal(said('\n\n<pasted_content id="7a06">\n分叉：计费按上游名认模型（S1）\n\n# 分叉：计费按上游名认模型（方案 S1，审核 #1 高）\n…做完直接提交，不用等「提交」。\n</pasted_content id="7a06">\n'), null)
  assert.equal(said('<hc from="t3p">改完停下等「提交」</hc>'), null)
})

test('停下说的话太长：留后面（要定的事写在最后）', () => {
  const text = `${'做了什么。'.repeat(1000)}需要你定：要不要改写 response.failed`
  const kept = stopRecord({ hook_event_name: 'Stop', last_assistant_message: text }, { HC_TERMINAL_ID: 't3x' }, 'T').text
  assert.ok(kept.length <= 4001 && kept.startsWith('…') && kept.endsWith('需要你定：要不要改写 response.failed'))
})
