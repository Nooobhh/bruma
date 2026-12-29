// bruma hooks install/remove：在临时家目录里装、卸，确认别人的 hook 原样留着、重装不重复、配置坏了不动它。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withAlma, withDocsCheck, withoutAlma, withoutDocsCheck, withoutPreToolUse, withoutSync, withPreToolUse, withSync } from '../../mac/hooks/hooks.mjs'

const CLI = new URL('../../bin/bruma.mjs', import.meta.url).pathname
const COMMAND = '"/opt/homebrew/bin/node" "/Users/x/.local/share/bruma/guard.mjs"'
const audit = { matcher: 'Write|Edit|MultiEdit', hooks: [{ type: 'command', command: '/Users/x/.claude/hooks/four-pillars-audit.sh' }] }

test('Claude Code 和 Codex：挂在 PreToolUse 上；重装不重复；摘下时别人的原样留着', () => {
  const before = { model: 'opus', hooks: { Stop: [], PostToolUse: [audit] } }
  const once = withPreToolUse(before, COMMAND)
  assert.deepEqual(once.hooks.PreToolUse, [{ matcher: 'Bash', hooks: [{ type: 'command', command: COMMAND, timeout: 10 }] }])
  assert.deepEqual(once.hooks.PostToolUse, [audit])
  assert.equal(once.model, 'opus')
  assert.deepEqual(withPreToolUse(once, COMMAND), once)
  assert.deepEqual(withoutPreToolUse(once), before)
  assert.deepEqual(before.hooks.PreToolUse, undefined, '不改传进来的对象')
  // 同一组里还有别人的 hook：只去掉我们那条。
  const shared = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other.sh' }, { type: 'command', command: COMMAND }] }] } }
  assert.deepEqual(withoutPreToolUse(shared).hooks.PreToolUse, [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other.sh' }] }])
})

test('Alma：挂在 tool.willExecute 上，只匹配 Bash，超时按毫秒', () => {
  const once = withAlma({}, COMMAND)
  assert.deepEqual(once, { hooks: { 'tool.willExecute': [{ matcher: '^Bash$', hooks: [{ command: COMMAND, timeout: 5000 }] }] } })
  assert.deepEqual(withAlma(once, COMMAND), once)
  assert.deepEqual(withoutAlma(once), { hooks: {} })
})

test('开发进度同步：挂在四个会话事件上，和拦截互不干扰；重装不重复；摘下时别人的原样留着', () => {
  const SYNC = '"/opt/homebrew/bin/node" "/Users/x/.local/share/bruma/sync.mjs" claude'
  const mine = { hooks: [{ type: 'command', command: SYNC, timeout: 10 }] }
  const other = { hooks: [{ type: 'command', command: 'notify.sh' }] }
  const before = withPreToolUse({ hooks: { Stop: [other], SessionEnd: [], PostToolUse: [audit] } }, COMMAND)
  const once = withSync(before, SYNC)
  assert.deepEqual(once.hooks.SessionStart, [mine])
  assert.deepEqual(once.hooks.UserPromptSubmit, [mine])
  assert.deepEqual(once.hooks.Stop, [other, mine])
  assert.deepEqual(once.hooks.SessionEnd, [mine])
  assert.deepEqual(once.hooks.PreToolUse, before.hooks.PreToolUse)
  assert.deepEqual(withSync(once, SYNC), once)
  // 重装拦截不动同步，摘同步不动拦截。
  assert.deepEqual(withPreToolUse(once, COMMAND), once)
  const removed = withoutSync(once)
  assert.deepEqual(removed.hooks, { Stop: [other], PostToolUse: [audit], PreToolUse: before.hooks.PreToolUse })
  assert.deepEqual(withoutSync({ hooks: { Stop: [], PostToolUse: [audit] } }), { hooks: { Stop: [], PostToolUse: [audit] } }, '没挂过的不动')
  assert.deepEqual(withoutPreToolUse(once).hooks.Stop, [other, mine])
})

test('等打回：只给 Claude Code 的 Stop 再挂一条，在后台跑、退出码 2 叫醒会话，超时比等的 2 小时多 5 分钟；重装不重复，摘同步时一起摘', () => {
  const SYNC = '"/opt/homebrew/bin/node" "/Users/x/.local/share/bruma/sync.mjs" claude'
  const once = withSync({}, SYNC, { rewake: true })
  assert.deepEqual(once.hooks.Stop, [{ hooks: [{ type: 'command', command: SYNC, timeout: 10 }, { type: 'command', command: `${SYNC} --wait`, asyncRewake: true, timeout: 7500 }] }])
  assert.deepEqual(once.hooks.UserPromptSubmit, [{ hooks: [{ type: 'command', command: SYNC, timeout: 10 }] }])
  assert.deepEqual(withSync(once, SYNC, { rewake: true }), once)
  assert.deepEqual(withoutSync(once), { hooks: {} })
  assert.deepEqual(withSync({}, SYNC).hooks.Stop, [{ hooks: [{ type: 'command', command: SYNC, timeout: 10 }] }], 'Codex 没有 asyncRewake，不挂')
})

test('四件套自审提醒：挂在 Claude Code 的 PostToolUse 上，和别人的四件套 hook 并存；重装不重复；摘下时别人的原样留着', () => {
  const DOCS = '"/opt/homebrew/bin/node" "/Users/x/.local/share/bruma/docs-check.mjs"'
  const mine = { matcher: 'Write|Edit|MultiEdit', hooks: [{ type: 'command', command: DOCS, timeout: 10 }] }
  const before = { hooks: { PostToolUse: [audit] } }
  const once = withDocsCheck(before, DOCS)
  assert.deepEqual(once.hooks.PostToolUse, [audit, mine])
  assert.deepEqual(withDocsCheck(once, DOCS), once)
  assert.deepEqual(withoutDocsCheck(once), before)
  assert.deepEqual(withoutDocsCheck({ hooks: { Stop: [] } }), { hooks: { Stop: [] } }, '没挂过的不动')
})

test('命令行：三处一起装、一起卸；没装的 agent 跳过；配置坏了不动它', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bruma-hooks-'))
  mkdirSync(join(home, '.claude'))
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { PostToolUse: [audit] } }))
  mkdirSync(join(home, '.config', 'alma'), { recursive: true })
  // 全局 git 忽略也写在临时家目录里，不碰本机真的。
  mkdirSync(join(home, '.config', 'git'), { recursive: true })
  writeFileSync(join(home, '.config', 'git', 'ignore'), '.DS_Store')
  const run = action => spawnSync(process.execPath, [CLI, 'hooks', action], { encoding: 'utf8', env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), CODEX_HOME: join(home, '.codex') } })
  const read = file => JSON.parse(readFileSync(join(home, file), 'utf8'))

  const installed = run('install')
  assert.equal(installed.status, 0, installed.stderr)
  assert.match(installed.stdout, /Codex：没装，跳过/)
  assert.ok(existsSync(join(home, '.local/share/bruma/guard.mjs')))
  const claude = read('.claude/settings.json')
  assert.deepEqual(claude.hooks.PostToolUse[0], audit)
  assert.match(claude.hooks.PostToolUse[1].hooks[0].command, /\.local\/share\/bruma\/docs-check\.mjs"$/)
  // 装上的四件套提醒真能用：改 ~/Project 下的 README 会提醒。
  const docs = spawnSync('sh', ['-c', claude.hooks.PostToolUse[1].hooks[0].command], {
    input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: join(home, 'Project/app/README.md') }, session_id: `s-${Date.now()}` }),
    encoding: 'utf8', env: { ...process.env, HOME: home } })
  assert.equal(docs.status, 0, docs.stderr)
  assert.match(JSON.parse(docs.stdout).hookSpecificOutput.additionalContext, /docs-contract/)
  assert.match(claude.hooks.PreToolUse[0].hooks[0].command, /\.local\/share\/bruma\/guard\.mjs"$/)
  assert.equal(read('.config/alma/hooks.json').hooks['tool.willExecute'][0].matcher, '^Bash$')
  assert.ok(existsSync(join(home, '.claude/settings.json.bruma-bak')))
  assert.ok(existsSync(join(home, '.local/share/bruma/sync.mjs')))
  assert.ok(existsSync(join(home, '.local/share/bruma/private-words.mjs')), '公开仓库的 pre-push 跑它')
  // worktree 建在仓库里的 .worktrees/：全局忽略它，原有的条目留着；重装不重复加。
  assert.match(installed.stdout, /git 全局忽略加了 \.worktrees\//)
  assert.equal(readFileSync(join(home, '.config/git/ignore'), 'utf8'), '.DS_Store\n.worktrees/\n')
  assert.doesNotMatch(run('install').stdout, /全局忽略/)
  assert.equal(readFileSync(join(home, '.config/git/ignore'), 'utf8'), '.DS_Store\n.worktrees/\n')
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']) assert.match(claude.hooks[event][0].hooks[0].command, /\.local\/share\/bruma\/sync\.mjs" claude$/)
  assert.match(claude.hooks.Stop[0].hooks[1].command, /\.local\/share\/bruma\/sync\.mjs" claude --wait$/)
  assert.equal(claude.hooks.Stop[0].hooks[1].asyncRewake, true)
  // 装上的等打回真能跑：这个会话没推过分支，马上退出、一个字不写。
  const waited = spawnSync('sh', ['-c', claude.hooks.Stop[0].hooks[1].command], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: 's-new' }), encoding: 'utf8', env: { ...process.env, HOME: home } })
  assert.equal(waited.status, 0, waited.stderr)
  assert.equal(waited.stdout + waited.stderr, '')
  assert.equal(read('.config/alma/hooks.json').hooks.Stop, undefined, 'Alma 不写代码，不挂同步')

  // 装上的规则文件真能用：拿一条全量测试喂给它。
  const project = join(home, 'app')
  mkdirSync(project)
  spawnSync('git', ['-C', project, 'init', '-q'])
  mkdirSync(join(project, '.bruma'))
  writeFileSync(join(project, '.bruma/project.yml'), 'box: 4c8g\nstages:\n  test:\n    - npm test\n')
  const guard = spawnSync('sh', ['-c', claude.hooks.PreToolUse[0].hooks[0].command], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: project }), encoding: 'utf8', env: { ...process.env, HOME: home } })
  assert.equal(guard.status, 2)

  // 装上的拦截规则顺带记推送：接入交付的仓库推自己的分支，记下是哪个会话推的（打回时交回给它）。
  assert.ok(existsSync(join(home, '.local/share/bruma/handoff.mjs')))
  const shipped = join(home, 'shipped')
  mkdirSync(join(shipped, '.bruma'), { recursive: true })
  spawnSync('git', ['-C', shipped, 'init', '-q', '-b', 'feat/x'])
  spawnSync('git', ['-C', shipped, 'remote', 'add', 'origin', 'https://github.com/owner/shipped.git'])
  writeFileSync(join(shipped, '.bruma', 'delivery.yml'), 'review: .bruma/review.md\n')
  const pushed = spawnSync('sh', ['-c', claude.hooks.PreToolUse[0].hooks[0].command], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push -u origin feat/x' }, cwd: shipped, session_id: 's-9', transcript_path: '/t/s-9.jsonl' }),
    encoding: 'utf8', env: { ...process.env, HOME: home } })
  assert.equal(pushed.status, 0, pushed.stderr)
  assert.equal(pushed.stdout, '')
  const { pusher } = await import('../../mac/hooks/handoff.mjs')
  assert.deepEqual({ ...pusher('owner/shipped', 'feat/x', join(home, '.local/share/bruma/handoff')), at: '-' },
    { repo: 'owner/shipped', branch: 'feat/x', agent: 'claude', session: 's-9', transcript: '/t/s-9.jsonl', cwd: shipped, host: 'mac', at: '-' })

  assert.equal(run('install').status, 0)
  assert.equal(read('.claude/settings.json').hooks.PreToolUse.length, 1, '重装不重复')
  assert.equal(read('.claude/settings.json').hooks.Stop.length, 1, '重装不重复')

  assert.equal(run('remove').status, 0)
  assert.deepEqual(read('.claude/settings.json'), { hooks: { PostToolUse: [audit] } })
  assert.deepEqual(read('.config/alma/hooks.json'), { hooks: {} })
  assert.ok(!existsSync(join(home, '.local/share/bruma/guard.mjs')))
  assert.ok(!existsSync(join(home, '.local/share/bruma/sync.mjs')))
  assert.ok(!existsSync(join(home, '.local/share/bruma/handoff.mjs')))
  assert.ok(!existsSync(join(home, '.local/share/bruma/docs-check.mjs')))
  assert.ok(!existsSync(join(home, '.local/share/bruma/private-words.mjs')))

  writeFileSync(join(home, '.claude', 'settings.json'), '{ 坏了')
  const broken = run('install')
  assert.notEqual(broken.status, 0)
  assert.match(broken.stderr, /不是合法的 JSON/)
  assert.equal(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'), '{ 坏了')
})
