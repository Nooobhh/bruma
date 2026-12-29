// bruma hooks install/remove：在临时家目录里装、卸，确认别人的 hook 原样留着、重装不重复、配置坏了不动它。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withDocsCheck, withoutDocsCheck, withoutPreToolUse, withPreToolUse } from '../../mac/hooks/hooks.mjs'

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

test('命令行：装卸本机 Hook，未安装的跳过，配置损坏时保留原件', () => {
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
  assert.ok(!existsSync(join(home, '.config/alma/hooks.json')))
  assert.ok(existsSync(join(home, '.claude/settings.json.bruma-bak')))
  assert.ok(existsSync(join(home, '.local/share/bruma/private-words.mjs')), '公开仓库的 pre-push 跑它')
  // worktree 建在仓库里的 .worktrees/：全局忽略它，原有的条目留着；重装不重复加。
  assert.match(installed.stdout, /git 全局忽略加了 \.worktrees\//)
  assert.equal(readFileSync(join(home, '.config/git/ignore'), 'utf8'), '.DS_Store\n.worktrees/\n.bruma/\n')
  assert.doesNotMatch(run('install').stdout, /全局忽略/)
  assert.equal(readFileSync(join(home, '.config/git/ignore'), 'utf8'), '.DS_Store\n.worktrees/\n.bruma/\n')
  const guard = spawnSync('sh', ['-c', claude.hooks.PreToolUse[0].hooks[0].command], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'bruma project confirm' }, cwd: home }), encoding: 'utf8', env: { ...process.env, HOME: home } })
  assert.equal(guard.status, 2)

  assert.equal(run('install').status, 0)
  assert.equal(read('.claude/settings.json').hooks.PreToolUse.length, 1, '重装不重复')

  assert.equal(run('remove').status, 0)
  assert.deepEqual(read('.claude/settings.json'), { hooks: { PostToolUse: [audit] } })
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
