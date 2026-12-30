// Claude Code 和 Codex 的执行点拦截，使用临时 Git 仓库。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DOCS, FREE_DOCS, busyTerminals, classify, leadRegistry, leadThreads, localOf, localLook, lookAt, mainOf, respond, split, stagesOf, terminalOf, verdict } from '../../mac/hooks/guard.mjs'

const GUARD = new URL('../../mac/hooks/guard.mjs', import.meta.url).pathname
// 测试不读本机的设置（executor.json）：HOME 换成空的临时目录，拦截读到的都是默认值或测试自己写的。
process.env.HOME = mkdtempSync(join(tmpdir(), 'bruma-guard-test-home-'))

/** 假的项目情况：`/work/boxci` 接了 boxci，`/work/plain` 没接，`/work/shipped` 接了交付，`/home/x/Project/side-work/a` 是工作侧。 */
function look(dir) {
  const project = (root, extra = {}) => ({ root, registered: true, stages: null, delivery: () => false, branch: () => 'feature', base: () => 'main',
    origin: () => `owner/${root.split('/').at(-1)}`, main: () => root, ...extra })
  if (dir.startsWith('/work/boxci')) return project('/work/boxci', { box: '4c8g', stages: ['test', 'build'] })
  if (dir.startsWith('/work/light')) return project('/work/light', { box: '4c8g', stages: ['test', 'build'], local: ['test'] })
  if (dir.startsWith('/work/plain')) return project('/work/plain')
  if (dir.startsWith('/work/shipped-main')) return project('/work/shipped-main', { delivery: () => true, branch: () => 'main' })
  if (dir.startsWith('/work/shipped')) return project('/work/shipped', { delivery: () => true })
  if (dir.startsWith('/work/ops')) return project('/work/ops', { registered: false, stages: ['test'] })
  if (dir.startsWith('/home/x/Project/cloned/.worktrees/a')) return project('/home/x/Project/cloned/.worktrees/a', { main: () => '/home/x/Project/cloned' })
  if (dir.startsWith('/home/x/Project/mine')) return project('/home/x/Project/mine')
  if (dir.startsWith('/home/x/Project/cloned')) return project('/home/x/Project/cloned')
  return null
}
/** 本机登记中只有 owner/app 启用了 CI/CD。 */
const remote = repo => repo === 'owner/app'
const blocked = (command, cwd) => verdict(command, cwd, look, remote) !== null

test('拆命令：引号、管道、子 shell、heredoc 里的文字不当命令', () => {
  assert.deepEqual(split(`cd web && npm test | tee "a b.log"; echo 'x && y'`), [['cd', 'web'], ['npm', 'test'], ['tee', 'a b.log'], ['echo', 'x && y']])
  assert.deepEqual(split(`echo $(go test ./...)`), [['echo', '$'], ['go', 'test', './...']])
  assert.deepEqual(split(`cat > .boxci.yml <<'EOF'\nstages:\n  test:\n    - go test ./...\nEOF\ngit add .boxci.yml`), [['cat'], ['git', 'add', '.boxci.yml']])
  assert.deepEqual(split(`git commit -m "跑了 go test ./... 全过"`), [['git', 'commit', '-m', '跑了 go test ./... 全过']])
})

test('拆命令：重定向连同目标去掉，不当成命令的词；不紧挨着的数字照样是词', () => {
  assert.deepEqual(split('git push -q origin feat/x 2>&1 | head -3'), [['git', 'push', '-q', 'origin', 'feat/x'], ['head', '-3']])
  assert.deepEqual(split('go test ./... > /tmp/out.log 2>/dev/null && echo ok'), [['go', 'test', './...'], ['echo', 'ok']])
  assert.deepEqual(split('sort < in.txt >> "out file.txt"; cat <<< "hi" | wc'), [['sort'], ['cat'], ['wc']])
  assert.deepEqual(split('echo 2 > f; echo done >&2'), [['echo', '2'], ['echo', 'done']])
})

test('整仓编译和全量测试：接了 boxci 的项目拦，只测一个包或文件的放行', () => {
  for (const command of ['npm test', 'cd web && npm test', 'npm run build', 'npm run test:unit', 'pnpm -C web build', 'yarn build', 'bun test',
    'npx vitest run', 'npx vitest', 'vite build', 'go build ./cmd/app', 'go test ./...', 'make', 'make build', 'pytest', 'python3 -m pytest',
    'FOO=1 time npm test', `bash -lc 'cd web && npm run build'`, 'npm exec -- vitest run']) {
    assert.ok(blocked(command, '/work/boxci'), command)
  }
  for (const command of ['npx vitest run src/a.test.ts', 'go test ./internal/x', 'go test', 'npm install', 'npm ci', 'npm run lint', 'npx tsc --noEmit',
    'pytest tests/test_a.py', 'make fmt', 'boxci run test build', 'git status', 'docker run --rm x', 'echo npm test']) {
    assert.ok(!blocked(command, '/work/boxci'), command)
  }
})

test('项目声明了轻阶段在本机跑：全量测试不拦；Go、Rust 整仓和镜像构建照旧拦', () => {
  assert.ok(!blocked('npm test', '/work/light'))
  assert.ok(blocked('npm run build', '/work/light'), '只有 test 在 local，build 仍应上机器')
  assert.equal(classify(['npm', 'run', 'test']).stage, 'test')
  assert.equal(classify(['npm', 'run', 'build']).stage, 'build')
  assert.ok(blocked('go build ./...', '/work/light'))
  assert.ok(blocked('docker build -t x .', '/work/light'))
  assert.ok(blocked('npm test', '/work/boxci'), '没声明的照旧拦')
  assert.deepEqual(localOf('description: x\nlocal: [test, "lint"]  # 轻的\nstages:\n  test: [npm test]\n'), ['test', 'lint'])
  assert.deepEqual(localOf('local:\n  - test\n  # 说明\n  - lint\nstages:\n  test: x\n'), ['test', 'lint'])
  assert.deepEqual(localOf('local: test\nstages:\n  test: x\n'), ['test'])
  assert.deepEqual(localOf('stages:\n  local: [npm test]\n'), [], '缩进着的 local 是个阶段名，不是声明')
})

test('worktree 建在仓库里面的 .worktrees/：~/Project 下建在仓库旁边的拦下并告诉它该建在哪；别处的、工作侧的不管', () => {
  const at = '/home/x/Project/cloned'
  for (const command of ['git worktree add ../cloned-topic -b feat/x', 'git worktree add -b feat/x ../cloned-topic origin/main', 'git worktree add -q --detach /home/x/Project/cloned-topic',
    'git worktree add wt/topic', 'cd .. && git -C cloned worktree add ../cloned-topic']) {
    assert.ok(blocked(command, at), command)
  }
  assert.match(verdict('git worktree add -b feat/x ../cloned-topic origin/main', at, look, remote), /在 \/home\/x\/Project\/cloned 里运行 `git worktree add \.worktrees\/cloned-topic/)
  for (const command of ['git worktree add .worktrees/topic -b feat/x', 'git worktree add -b feat/x .worktrees/topic origin/main', 'git worktree add .claude/worktrees/topic',
    'git worktree add /tmp/scratch/topic', 'git worktree add ~/bruma-work/abc12345 -b bruma/abc12345', 'git worktree list', 'git worktree remove ../cloned-topic', 'git worktree prune']) {
    assert.ok(!blocked(command, at), command)
  }
  // 已经在一个 worktree 里：再开一个，照样按主仓库算。
  assert.ok(!blocked('git worktree add ../b -b feat/b', '/home/x/Project/cloned/.worktrees/a'))
  assert.ok(blocked('git worktree add ../../../cloned-b -b feat/b', '/home/x/Project/cloned/.worktrees/a'))
  assert.ok(!blocked('git worktree add ../a-topic', '/home/x/Project/side-work/a'), '工作侧不管')
  assert.ok(!blocked('git worktree add ../outside-topic', '/tmp/outside'), '不在 ~/Project 下的不管')
})

test('读真的仓库：worktree 认得出主仓库在哪', () => {
  // macOS 的临时目录是个软链，git 记的是真实路径。
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-wt-')))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, stdio: 'pipe' })
  git('init', '-q'); writeFileSync(join(root, 'a.txt'), 'a'); git('add', '-A'); git('commit', '-q', '-m', 'init')
  git('worktree', 'add', '-q', '-b', 'feat/x', '.worktrees/x')
  assert.equal(mainOf(join(root, '.worktrees', 'x')), root)
  assert.equal(mainOf(root), root)
  assert.equal(lookAt(join(root, '.worktrees', 'x')).main(), root)
  assert.equal(mainOf('/no/such/dir'), '/no/such/dir')
})

test('没接 boxci 的项目：只拦 Go、Rust 整仓、镜像构建这几类；前端和小项目照常在本机跑', () => {
  for (const command of ['go test ./...', 'go vet ./...', 'cargo build --release', 'cargo test', 'docker build -t x .', 'docker compose -f c.yml build',
    'docker compose up --build', 'docker buildx build .', 'mvn package', './gradlew build']) {
    assert.ok(blocked(command, '/work/plain'), command)
  }
  for (const command of ['npm test', 'npm run build', 'go build ./cmd/app', 'make', 'cargo fmt', 'docker compose up -d']) {
    assert.ok(!blocked(command, '/work/plain'), command)
  }
})

test('跟着 cd 判断是哪个项目；工作侧项目和不在仓库里的目录不管编译', () => {
  assert.ok(blocked('cd /work/boxci/web && npm test', '/tmp'))
  assert.ok(!blocked('cd /tmp && npm test', '/work/boxci'))
  assert.ok(!blocked('go test ./...', '/work/ops'))
  assert.ok(!blocked('go test ./...', '/nowhere'))
})

test('拦下时告诉 agent 该怎么做：用 boxci 跑哪几个阶段，或者先接入 boxci', () => {
  assert.match(verdict('npm test', '/work/boxci', look), /boxci run <阶段>.*test、build/)
  assert.match(verdict('go test ./...', '/work/plain', look), /先照 boxci 技能.*\.bruma\/project\.yml.*stages/)
})

test('接入交付的仓库：不自己合并、不直推 main；推自己的分支照常', () => {
  for (const command of ['gh pr merge 7 --squash', 'gh pr merge --auto 7', 'git push origin main', 'git push origin HEAD:main', 'git push -f origin +main',
    'git push origin :main', 'git push --all origin', 'git -C /work/shipped push origin main', 'git push origin feature:refs/heads/main']) {
    assert.ok(blocked(command, '/work/shipped'), command)
  }
  for (const command of ['git push -u origin feature', 'git push origin HEAD', 'git push', 'git push --dry-run origin main', 'git push origin --delete old-branch', 'gh pr ready 7']) {
    assert.ok(!blocked(command, '/work/shipped'), command)
  }
  // 当前在 main 上，什么都不写的 push 就是推 main。
  assert.ok(blocked('git push', '/work/shipped-main'))
  assert.ok(blocked('git push origin HEAD', '/work/shipped-main'))
  assert.ok(!blocked('git push --tags', '/work/shipped-main'))
  // 没接入交付的仓库照旧在本地合进 main、推 main。
  assert.ok(!blocked('git push origin main', '/work/plain'))
  assert.ok(!blocked('gh pr merge 3', '/work/plain'))
})

test('允许自己创建 PR；不能通过文档提交或工单形状的分支推默认分支', () => {
  for (const command of ['gh pr create --fill', 'gh pr create --draft', 'gh pr create -R owner/app']) {
    assert.equal(verdict(command, '/work/shipped', look, remote), null)
  }
  for (const command of ['git add README.md && git commit -m "docs: edit" && git push origin main', 'git push origin bruma/abcd1234:main']) {
    assert.match(verdict(command, '/work/shipped', look, remote), /bruma ship owner\/shipped#/)
  }
})

test('已登记的项目检查英文 Conventional Commits；看不到标题的、未登记的不管', () => {
  const mine = '/home/x/Project/mine'
  for (const command of ['git commit -m "修复登录"', 'git commit -qam wip', 'git -C /home/x/Project/mine commit -m "Fix login"', 'git add -A && git commit --message="feat:x"',
    'git commit -m"chore: 发布 1.0.0"', `git commit -m "$(cat <<'EOF'\n添加功能\n\nCo-Authored-By: x\nEOF\n)"`]) {
    assert.match(verdict(command, mine, look, remote) ?? '', /提交标题.*Conventional Commits/, command)
  }
  assert.match(verdict('git commit -m "修复登录"', mine, look, remote), /“修复登录”用了中文/)
  for (const command of ['git commit -m "fix(sync): keep the cursor after a restart"', 'git commit -qam "feat!: drop v1"', 'git commit -m "docs: x" -m "正文"',
    `git commit -m "$(cat <<'EOF'\nfeat: add x\n\nCo-Authored-By: x\nEOF\n)"`, 'git commit -F msg.txt', 'git commit --amend --no-edit', 'git commit -m "$MSG"', 'git commit', 'git status']) {
    assert.equal(verdict(command, mine, look, remote), null, command)
  }
  for (const cwd of ['/home/x/Project/side-work/a', '/work/ops']) assert.equal(verdict('git commit -m "修复"', cwd, look, remote), null, cwd)
})

test('合并命令点名了仓库：去看那个仓库接没接交付，不看当前目录', () => {
  for (const command of ['gh pr merge 7 -R owner/app', 'gh pr merge 7 --repo=owner/app', 'gh pr merge https://github.com/owner/app/pull/7',
    'gh api -X PUT repos/owner/app/pulls/7/merge', 'curl -X PUT https://api.github.com/repos/owner/app/pulls/7/merge']) {
    assert.ok(blocked(command, '/tmp'), command)
  }
  // 没接入交付的仓库照常合并：比如 media-app 那样的项目。
  for (const command of ['gh pr merge 2 --repo owner/media-app --merge', 'gh api -X PUT repos/owner/other/pulls/7/merge']) {
    assert.ok(!blocked(command, '/tmp'), command)
    assert.ok(!blocked(command, '/work/shipped'), command)
  }
  // 点名的就是当前目录的仓库：看本地，不去问 GitHub。
  assert.ok(blocked('gh pr merge 7 -R owner/shipped', '/work/shipped'))
  assert.ok(!blocked('gh pr merge 7 -R owner/plain', '/work/plain'))
  // GraphQL 看不出仓库，按当前目录判断。
  const graphql = `gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`
  assert.ok(blocked(graphql, '/work/shipped'))
  assert.ok(!blocked(graphql, '/tmp'))
  assert.ok(!blocked('gh api repos/owner/app/pulls/7', '/tmp'))
})

test('Codex 有时把命令传成数组', () => {
  assert.ok(blocked(['/bin/zsh', '-lc', 'cd /work/boxci && npm test'], '/tmp'))
  assert.equal(classify(['/bin/zsh', '-lc', 'echo hi']), null)
})

test('Alma 看板停用了：建看板、加卡片、开工、发话、挪进进行中都拦下，指向统筹；看、挪到别的列、删放行', () => {
  for (const command of ['alma board new "0.3.x bug 修复" --cwd /p --parallel 3', 'alma board add b_psrits "5c-1" --run', 'cd /p && alma board run c_1', 'alma board send c_1 "提交"', '~/.local/bin/alma board move c_1 doing']) {
    assert.match(verdict(command, '/work/plain', look), /Alma 看板停用了，多步任务用统筹派：先 `alma lead start[\s\S]*alma lead spawn[\s\S]*最多 3 个[\s\S]*统筹模式被用户关了的会话自己做/, command)
  }
  assert.equal(verdict('alma board show "5c" && alma board move c_1 done && alma board delete b_1 && alma board ls', '/work/plain', look), null)
})

test('统筹开子会话：统筹模式开着才能开；同时在干活的最多 3 个（刚开的、同一条命令里前面开的也算）；子会话不再往下派；派到别的电脑的不管', () => {
  const NOW = Date.now()
  /** t37 是统筹：t3a 在干活，t3b 刚开出来，t3c 停着，t3d 做完了；Alma 对话 th_1 也是统筹；t38 当过统筹、统筹模式被用户关了。 */
  const threads = [
    { ref: 'herdr:hc:t3a', lead: 'herdr:hc:t37', archived: false, created: NOW - 3600_000 },
    { ref: 'herdr:hc:t3b', lead: 'herdr:hc:t37', archived: false, created: NOW - 30_000 },
    { ref: 'herdr:hc:t3c', lead: 'herdr:hc:t37', archived: false, created: NOW - 3600_000 },
    { ref: 'herdr:hc:t3d', lead: 'herdr:hc:t37', archived: true, created: NOW - 3600_000 },
    { ref: 'herdr:hc:t4a', lead: 'alma:th_1', archived: false, created: NOW - 3600_000 },
  ]
  const busy = new Set(['t3a', 't4a'])
  let reads = 0
  const leads = new Map([['herdr:hc:t37', true], ['alma:th_1', true], ['herdr:hc:t38', false]])
  const team = self => ({ self, registry: () => { reads++; return { leads, threads } }, busy: () => busy })
  const spawn = (command, self = 'herdr:hc:t37') => verdict(command, '/work/plain', look, undefined, team(self))
  assert.equal(spawn(`alma lead spawn "拆分：测试" --file - <<'EOF'\n做\nEOF`), null, '在干活的 2 个，还能开一个')
  assert.match(spawn('alma lead spawn "一" "做" && alma lead spawn --agent codex "二" "做"'), /拦下了：`alma lead spawn 二`。一个统筹同时在干活的子会话最多 3 个（现在 3 个[\s\S]*alma lead wait --any/)
  busy.add('t3c')
  assert.match(spawn('alma lead spawn --cwd /p "三" "做"'), /拦下了：`alma lead spawn 三`/)
  assert.equal(spawn('alma lead spawn --computer "Home PC" "三" "做"'), null)
  assert.equal(spawn('alma lead spawn "一" "做"', 'alma:th_1'), null)
  assert.match(spawn('alma lead spawn --lead herdr:hc:t37 "三" "做"', null), /最多 3 个/, '写明了统筹的，按它算')
  assert.match(spawn('alma lead spawn "再拆" "做"', 'herdr:hc:t3c'), /你是统筹（herdr:hc:t37）开的子会话，不再往下派活/)
  assert.match(spawn('alma lead spawn "下一步" "做"', 'herdr:hc:t3d'), /还没开统筹模式[\s\S]*alma lead start --goal/, '统筹标了做完的，当回普通会话')
  assert.match(spawn('alma lead spawn "改项目说明" "做"', 'herdr:hc:t38'), /统筹模式关着：这件活自己做[\s\S]*alma lead send/)
  assert.match(spawn('alma lead start && alma lead spawn "一" "做"', 'herdr:hc:t38'), /拦下了：`alma lead start`。这个会话的统筹模式是关着的[\s\S]*标签页菜单/, '关了的不自己重开')
  assert.equal(spawn('alma lead send 12 "派活方用户回「按推荐」" && alma lead wait --any && alma lead archive #12', 'herdr:hc:t38'), null, '已有的子会话照常转话、等、标做完')
  assert.match(spawn('alma lead spawn "一" "做"', 'herdr:hc:t39'), /还没开统筹模式/)
  assert.equal(spawn('alma lead start --goal "拆测试" && alma lead spawn "一" "做"', 'herdr:hc:t39'), null, '先开统筹模式再派')
  assert.equal(spawn('alma lead start', 'herdr:hc:t37'), null)
  assert.equal(spawn('alma lead spawn "一" "做"', null), null, '不知道是谁在开的不管')
  reads = 0
  assert.equal(spawn('alma lead status && alma lead wait --any && alma lead archive #1 && git status'), null)
  assert.equal(reads, 0, '别的命令不读统筹的登记')
  // respond 认出跑命令的会话：herdr 里看 HC_TERMINAL_ID，Alma 看线程编号。
  const saved = process.env.HC_TERMINAL_ID
  try {
    process.env.HC_TERMINAL_ID = 't3c'
    assert.equal(respond({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'alma lead spawn "再拆" "做"' }, cwd: '/work/plain' }, look, () => {}, undefined, team).code, 2)
    delete process.env.HC_TERMINAL_ID
    assert.equal(respond({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'alma lead spawn "再拆" "做"' }, cwd: '/work/plain' }, look, () => {}, undefined, team).code, 0)
  } finally { if (saved === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = saved }
})

test('统筹的登记：读 Alma 的 leads.json，统筹模式开没开、派到本机 herdr 的子会话；读不懂、没有文件当没有', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-leads-'))
  const file = join(dir, 'leads.json')
  writeFileSync(file, JSON.stringify({ version: 2, leads: {
    'herdr:hc:t7n': { ref: 'herdr:hc:t7n', active: false, children: [
      { ref: 'herdr:hc:t7p', number: 1, label: '卡A', archived: true, createdAt: 5 },
      { ref: 'herdr:hc:t7q', number: 2, label: '卡B', createdAt: 6 },
      { ref: 'herdr:pc1/hc:t1', computer: 'Home PC', archived: false, createdAt: 7 },
      { ref: 'alma:th_9', archived: false, createdAt: 8 },
    ] },
    'alma:th_1': { ref: 'alma:th_1', active: true, children: [{ ref: 'herdr:hc:t8a', archived: false }] },
  } }))
  assert.deepEqual(leadThreads(file), [
    { ref: 'herdr:hc:t7p', lead: 'herdr:hc:t7n', archived: true, created: 5 },
    { ref: 'herdr:hc:t7q', lead: 'herdr:hc:t7n', archived: false, created: 6 },
    { ref: 'herdr:hc:t8a', lead: 'alma:th_1', archived: false, created: 0 },
  ])
  assert.deepEqual([...leadRegistry(file).leads], [['herdr:hc:t7n', false], ['alma:th_1', true]])
  writeFileSync(file, JSON.stringify({ version: 3, leads: {} }))
  assert.deepEqual(leadThreads(file), [])
  writeFileSync(file, '{')
  assert.deepEqual(leadThreads(file), [])
  assert.deepEqual(leadThreads(join(dir, 'missing.json')), [])
  assert.equal(terminalOf('herdr:hc:t7p'), 't7p')
  assert.equal(terminalOf('herdr:pc1/hc:t1'), undefined)
  assert.equal(terminalOf('alma:th_1'), undefined)
})

test('本机 herdr 里在干活的终端：真的去问 hc；问不到当没有', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-hc-'))
  const hc = join(dir, 'hc')
  writeFileSync(hc, `#!/bin/sh
[ "$1 $2" = "ls --json" ] || exit 2
echo '{"terminals":[{"address":"t1","status":"working"},{"address":"t2","status":"blocked"},{"address":"t3","status":"done"},{"address":"t4","status":null}]}'
`, { mode: 0o755 })
  assert.deepEqual([...busyTerminals(hc)], ['t1', 't2'])
  assert.deepEqual([...busyTerminals(join(dir, 'missing'))], [])
})

test('Claude Code 和 Codex 拦下时退出码 2 并解释原因', () => {
  const claude = respond({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: '/work/boxci' }, look)
  assert.equal(claude.code, 2)
  assert.match(claude.stderr, /boxci run/)
  assert.deepEqual(respond({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/a' }, cwd: '/work/boxci' }, look), { code: 0 })
  assert.deepEqual(respond({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: '/work/boxci' }, look), { code: 0 })
  assert.equal(respond({ tool_name: 'Bash', turn_id: 'turn', tool_input: { command: 'npm test' }, cwd: '/work/boxci' }, look).code, 2)
})

test('文档名单与 Worker 分流一致', async () => {
  const lanes = await import('../../mac/executor/lanes.ts')
  assert.deepEqual(FREE_DOCS, lanes.FREE_DOCS)
  assert.deepEqual(DOCS, lanes.DOCS)
})

test('读真的仓库：project.yml 写了 stages 就算接了 boxci；只在工作区里放了它还不算接了交付', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-project-'))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma', 'project.yml'), 'description: 练手\n')
  assert.equal(lookAt(root).stages, null, '没写 stages：没接 boxci')
  assert.equal(lookAt(root).delivery(), false)
  writeFileSync(join(root, '.boxci.yml'), 'stages:\n  old:\n    - make\n')
  assert.equal(lookAt(root).stages, null, '没有阶段也不回退')
  writeFileSync(join(root, '.bruma', 'project.yml'), 'description: 练手\nstages:\n  test:\n    - npm test\ndelivery:\n  check: test\n')
  assert.deepEqual(lookAt(root).stages, ['test'])
  assert.deepEqual(lookAt(root).local, [], 'project.yml 写了 stages：local 只认它的')
  assert.equal(lookAt(root).delivery(), false, '只有配置文件不能推断接入')
})

// 模拟已登记、Worker 没有给出阶段，走主仓库的 boxci 配置。
const registered = dir => lookAt(dir, () => [{ path: realpathSync(dir) }])
test('读真的仓库：仅有 .boxci.yml 时忽略阶段和 local，写进 project.yml 才生效', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-local-'))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  writeFileSync(join(root, '.boxci.yml'), 'local: [test]\nstages:\n  test: npm test\n  build: npm run build\n')
  assert.equal(lookAt(root).stages, null)
  assert.deepEqual(lookAt(root).local, [])
  assert.equal(verdict('npm run build', root, registered), null)
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma/project.yml'), 'integration: none\nci:\n  box: 4c8g\n  local: [test]\n  stages:\n    test: npm test\n    build: npm run build\n')
  assert.deepEqual(lookAt(root).stages, ['test', 'build'])
  assert.deepEqual(lookAt(root).local, ['test'])
  assert.equal(verdict('npm test', root, registered), null, '轻阶段在本机跑')
  assert.match(verdict('go test ./...', root, registered), /boxci run/, 'Go 整仓照旧上机器')
  writeFileSync(join(root, '.bruma/project.yml'), 'description: 练手\nstages:\n  test:\n    - npm test\n')
  assert.equal(verdict('npm test', root, registered), null, '没写 box：默认本机')
  for (const box of ['worker', 'local']) {
    writeFileSync(join(root, '.bruma/project.yml'), `ci: { box: ${box}, stages: { test: npm test } }`)
    assert.equal(verdict('npm test', root, registered), null)
    assert.match(verdict('go test ./...', root, registered), /boxci run .*--box/)
  }
  assert.deepEqual(lookAt(root).local, [], 'project.yml 写了 stages：local 只认它的')
})

test('Hook 识别行内 ci.stages，并只豁免配置为 local 的阶段', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-flow-ci-'))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma/project.yml'), 'description: demo\nintegration: none\nci: { stages: { test: npm test, build: npm run build }, box: "4c8g", local: [test] }\n')
  assert.deepEqual(lookAt(root).stages, ['test', 'build'])
  assert.deepEqual(lookAt(root).local, ['test'])
  assert.equal(verdict('npm test', root, registered), null)
  assert.match(verdict('npm run build', root, registered), /boxci run/)
})

test('Hook 只从 ci 顶层读取 box，且识别带引号的键和值', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-box-scope-'))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  mkdirSync(join(root, '.bruma'))
  const file = join(root, '.bruma/project.yml')
  for (const [config, expected] of [
    ['ci: { env: { box: local }, box: remote-machine, stages: { test: npm test } }', 'remote-machine'],
    ['ci: { env: { box: remote-machine }, stages: { test: npm test } }', undefined],
    ['ci: { "box": "remote-machine", stages: { test: npm test } }', 'remote-machine'],
    ["ci: { 'box': 'remote-machine', stages: { test: npm test } }", 'remote-machine'],
    ['"ci":\n  box: remote-machine\n  stages:\n    test: npm test\n', 'remote-machine'],
    ["'ci':\n  'box': 'remote-machine'\n  stages:\n    test: npm test\n", 'remote-machine'],
  ]) {
    writeFileSync(file, config)
    const project = lookAt(root)
    assert.equal(project.box, expected, config)
    assert.equal(verdict('npm test', root, registered) !== null, expected === 'remote-machine', config)
  }
})

test('ci.local 只豁免对应的 npm 阶段，不放行未标成本机的全量测试', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-ci-local-'))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.boxci.yml'), 'local: [test]\nstages: { test: npm test, obsolete: npm run obsolete }\n')
  writeFileSync(join(root, '.bruma/project.yml'), 'description: demo\nintegration: none\nci: # independent\n  box: remote\n  local: [lint]\n  stages:\n    test: npm test\n    lint: npm run lint\ncd: { publish: ./publish.sh }\n')
  const project = lookAt(root)
  assert.deepEqual(project.stages, ['test', 'lint'])
  assert.deepEqual(project.local, ['lint'])
  assert.match(verdict('npm test', root, registered), /boxci run/)
  assert.equal(verdict('npm run lint', root, registered), null)
})
test('project.yml 阶段名和本机阶段支持嵌套、行内与任意一致缩进', () => {
  assert.deepEqual(stagesOf('# 注释\nstages:\n  test:\n    - npm test\n  build:\n    - |\n      docker build .\nenv:\n  A: b\n'), ['test', 'build'])
  assert.deepEqual(stagesOf('ci:\n  stages: { test: npm test, build: npm run build }\n  local: [test]\n'), ['test', 'build'])
  assert.deepEqual(stagesOf('ci:\n    stages:\n        test:\n          - npm test\n        lint:\n          - npm run lint\n    local: [lint]\n'), ['test', 'lint'])
  assert.deepEqual(localOf('ci:\n    stages: { test: npm test, lint: npm run lint }\n    local: [lint]\n'), ['lint'])
})

test('作为 hook 运行：拦下退出码 2；输入坏了、出错一律放行；你设了 BRUMA_GUARD=off 整体放行', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-run-'))
  execFileSync('git', ['-C', root, 'init', '-q'])
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma/project.yml'), 'box: 4c8g\nstages:\n  test:\n    - npm test\n')
  const run = (input, env = {}) => spawnSync(process.execPath, [GUARD], { input, encoding: 'utf8', env: { ...process.env, HOME: root, ...env } })
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'bruma project confirm' }, cwd: root })
  const hit = run(input)
  assert.equal(hit.status, 2)
  assert.match(hit.stderr, /不能自行确认启用/)
  assert.equal(run(input, { BRUMA_GUARD: 'off' }).status, 0)
  assert.equal(run('不是 JSON').status, 0)
  assert.equal(run('').status, 0)
})

test('独立模式：Agent 不代用户确认补发，仍能查进度', () => {
  const sha = 'a'.repeat(40)
  for (const command of [`bruma backfill example/demo --commit ${sha}`, `node /tmp/bruma.mjs --json --commit ${sha} backfill example/demo`,
    `env A=1 /bin/bruma --wait backfill example/demo --commit=${sha}`]) {
    assert.match(verdict(command, '/work', () => false), /不能代用户确认补发/)
  }
  assert.equal(verdict('bruma worker cicd status --json', '/work', () => false), null)
})

test('独立模式：配置确认只能由用户执行，允许起草和查询', () => {
  const local = () => null
  for (const command of ['bruma project confirm', 'node /tmp/bruma.mjs project confirm /work',
    'env A=1 /bin/bruma --json project confirm', 'bruma project register /work --integration full']) {
    assert.match(verdict(command, '/work', local), /不能自行确认启用/)
  }
  for (const command of ['bruma project list', 'bruma project register --draft --integration ci', 'printf "bruma project confirm"']) {
    assert.equal(verdict(command, '/work', local), null)
  }
})

test('独立模式：构建、标题和工作树规则仅看主仓库登记，不看位置或开关', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-local-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.git'))
  const commands = ['go build ./...', 'git commit -m bad', 'git worktree add ../sibling']
  for (const registered of [false, true]) {
    const { look, remote } = localLook({ projects: root }, () => registered ? [{ path: root, delivery: false }] : [])
    for (const command of commands) assert.equal(!!verdict(command, root, look, remote), registered, command)
    assert.equal(verdict('git worktree add .worktrees/test', root, look, remote), null)
  }
})
