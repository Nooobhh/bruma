// 执行点拦截：命令怎么拆、哪些拦哪些放、三种 agent 各怎么回；读项目情况用真的临时 git 仓库，不碰你的配置。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DELIVERY_FILES, DOCS, FREE_DOCS, almaWorkspace, busyTerminals, classify, dispatchRecords, dispatchesIn, leadRegistry, leadThreads, localOf, localLook, lookAt, mainOf, noteDispatches, paneParent, paneTicket, pushesIn, remoteDelivery, respond, split, stagesOf, suspicious, terminalOf, upstreamOf, verdict } from '../../mac/hooks/guard.mjs'
import { dispatchOf, listDispatches, noteDispatch } from '../../mac/hooks/handoff.mjs'

const GUARD = new URL('../../mac/hooks/guard.mjs', import.meta.url).pathname
// 测试不读本机的设置（executor.json）：HOME 换成空的临时目录，拦截读到的都是默认值或测试自己写的。
process.env.HOME = mkdtempSync(join(tmpdir(), 'bruma-guard-test-home-'))

/** 假的项目情况：`/work/boxci` 接了 boxci，`/work/plain` 没接，`/work/shipped` 接了交付，`/home/x/Project/side-work/a` 是工作侧。 */
function look(dir) {
  const project = (root, extra = {}) => ({ root, excluded: false, production: ['web-1'], mine: () => false, stages: null, delivery: () => false, branch: () => 'feature', base: () => 'main', origin: () => `owner/${root.split('/').at(-1)}`,
    docsOnly: () => false, staged: () => [], changed: () => ['app.js', 'CHANGELOG.md'], main: () => root, ...extra })
  // shipped-docs：main 上只改了文档、分支上也只改了文档。
  if (dir.startsWith('/work/shipped-docs')) return project('/work/shipped-docs', { delivery: () => true, branch: () => 'main', docsOnly: (source, target, files) => files.includes('README.md'), changed: () => ['ROADMAP.md', 'CHANGELOG.md'] })
  // shipped-pending：在 main 上，还没有要推的提交；暂存区里有 app.js 时 git add -A、commit -a 会带上它。
  if (dir.startsWith('/work/shipped-pending')) return project('/work/shipped-pending', { delivery: () => true, branch: () => 'main',
    docsOnly: (source, target, files, extra = []) => extra.length > 0 && extra.every(file => files.includes(file)), staged: wide => wide ? ['app.js'] : [] })
  if (dir.startsWith('/work/shipped-unknown')) return project('/work/shipped-unknown', { delivery: () => true, changed: () => null })
  if (dir.startsWith('/work/boxci')) return project('/work/boxci', { box: '4c8g', stages: ['test', 'build'] })
  if (dir.startsWith('/work/light')) return project('/work/light', { box: '4c8g', stages: ['test', 'build'], local: ['test'] })
  if (dir.startsWith('/work/plain')) return project('/work/plain')
  if (dir.startsWith('/work/shipped-main')) return project('/work/shipped-main', { delivery: () => true, branch: () => 'main' })
  if (dir.startsWith('/work/shipped')) return project('/work/shipped', { delivery: () => true })
  if (dir.startsWith('/work/ops')) return project('/work/ops', { excluded: true, stages: ['test'] })
  // ~/Project 下的仓库：fresh 还没有 origin，cloned 有别人的 origin；outside 不在 ~/Project 下。
  // 仓库里面的一个 worktree：它的主仓库是 cloned。
  if (dir.startsWith('/home/x/Project/cloned/.worktrees/a')) return project('/home/x/Project/cloned/.worktrees/a', { workspace: true, remote: () => 'x', main: () => '/home/x/Project/cloned' })
  if (dir.startsWith('/home/x/Project/fresh')) return project('/home/x/Project/fresh', { workspace: true, remote: () => '' })
  if (dir.startsWith('/home/x/Project/mine')) return project('/home/x/Project/mine', { workspace: true, remote: () => 'git@github.com:myname/mine.git', mine: () => true })
  if (dir.startsWith('/home/x/Project/cloned')) return project('/home/x/Project/cloned', { workspace: true, remote: () => 'https://github.com/someone/cloned.git' })
  if (dir.startsWith('/home/x/Project/side-work/a')) return project('/home/x/Project/side-work/a', { workspace: true, excluded: true, remote: () => '' })
  if (dir.startsWith('/tmp/outside')) return project('/tmp/outside', { remote: () => '' })
  // 中台派的工单的 worktree：分支 bruma/<工单前8位>。
  if (dir.startsWith('/work/ticket')) return project('/work/ticket', { delivery: () => true, branch: () => 'bruma/1a2b3c4d' })
  return null
}
/** 假的 GitHub：只有 owner/app 接入了交付。 */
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

test('记推送：接入交付的仓库推了哪条分支、开 PR 用的哪条分支；删分支、只推标签、演练的、没接交付的不记', () => {
  const at = (command, cwd = '/work/shipped') => pushesIn(command, cwd, look).map(item => `${item.repo}#${item.branch}@${item.dir}`)
  assert.deepEqual(at('git push -u origin feat/x'), ['owner/shipped#feat/x@/work/shipped'])
  assert.deepEqual(at('git push -q origin feat/x 2>&1 | grep -v "^remote:"'), ['owner/shipped#feat/x@/work/shipped'], '2>&1 不是分支')
  assert.deepEqual(at('git push'), ['owner/shipped#feature@/work/shipped'])
  assert.deepEqual(at('git push origin HEAD'), ['owner/shipped#feature@/work/shipped'])
  assert.deepEqual(at('git add -A && git commit -m x && git push origin HEAD:refs/heads/fix/y'), ['owner/shipped#fix/y@/work/shipped'])
  assert.deepEqual(at('gh pr create --fill'), ['owner/shipped#feature@/work/shipped'])
  // bruma ship 自己推分支、开 PR：也算这个会话推的，打回时意见才交得回来。
  assert.deepEqual(at('bruma ship --body-file /tmp/pr.md'), ['owner/shipped#feature@/work/shipped'])
  assert.deepEqual(at('git commit -qam x && node bin/bruma.mjs ship --full --body-file pr.md'), ['owner/shipped#feature@/work/shipped'])
  assert.deepEqual(at('bruma ship --dry'), [])
  assert.deepEqual(at('bruma health'), [])
  assert.deepEqual(at('gh pr create --head me:feat/z --title t'), ['owner/shipped#feat/z@/work/shipped'])
  assert.deepEqual(at('git push -u origin feature && gh pr create --fill'), ['owner/shipped#feature@/work/shipped'])
  assert.deepEqual(at('cd /work/shipped && git push', '/tmp'), ['owner/shipped#feature@/work/shipped'])
  assert.deepEqual(at('git -C /work/shipped push origin feat/x', '/tmp'), ['owner/shipped#feat/x@/work/shipped'])
  for (const command of ['git push --dry-run origin feat/x', 'git push origin --delete old', 'git push --tags', 'git status', 'gh pr view 3']) assert.deepEqual(at(command), [], command)
  assert.deepEqual(at('git push -u origin feat/x', '/work/plain'), [])
})

test('README 直推 main：只改 README.md、README.zh-CN.md 的提交放行；强推、--all、删分支、混了别的文件照旧拦', () => {
  for (const command of ['git push', 'git push origin main', 'git push origin HEAD:main', 'git push -u origin main']) assert.ok(!blocked(command, '/work/shipped-docs'), command)
  for (const command of ['git push -f origin main', 'git push --force-with-lease origin main', 'git push origin +main', 'git push --all origin', 'git push origin :main']) {
    assert.ok(blocked(command, '/work/shipped-docs'), command)
  }
  // shipped-main 上推的提交改了别的文件。
  assert.match(verdict('git push origin main', '/work/shipped-main', look, remote), /只改 README\.md、README\.zh-CN\.md 的提交可以直接推 main/)
})

test('同一条命令里先提交 README 再推 main：按前面 add、commit 的文件算，只有 README 就放行；带了别的、CLAUDE.md 和 ROADMAP（只留本机）、整个工作区、没提交、强推照旧拦', () => {
  for (const command of [
    'git add README.md && git commit -q -m "docs: note" && git push -q origin main 2>&1 | tail -3',
    'git add README.md README.zh-CN.md\ngit commit -q -F - <<\'EOF\'\ndocs: x\nEOF\ngit push -q origin main',
    'git commit -qm x README.md && git push origin HEAD:main',
  ]) assert.equal(verdict(command, '/work/shipped-pending', look, remote), null, command)
  assert.equal(verdict('cd /work/shipped-pending && git add README.md && git commit -m x && git push', '/tmp', look, remote), null, '先 cd 进去')
  for (const command of [
    'git add README.md src/app.js && git commit -m x && git push origin main',
    'git add ROADMAP.md && git commit -m x && git push origin main',
    'git add CLAUDE.md README.md && git commit -m x && git push origin main',
    'git add -A && git commit -m x && git push origin main',
    'git add README.md && git commit -qam x && git push origin main',
    'git add . && git commit -m x && git push origin main',
    'git add README.md && git push origin main',
    'git add README.md && git commit -m x && git push -f origin main',
    'git add README.md && git commit -m x && git push origin feat:main',
  ]) assert.ok(blocked(command, '/work/shipped-pending'), command)
})

test('只改文档的分支不单独开 PR：文档（含 CLAUDE.md、ROADMAP、CHANGELOG）以外一个文件都没改就拦，让它跑 bruma ship 直接合入；改了代码、算不出来、没接交付的照常', () => {
  const reason = verdict('gh pr create --fill', '/work/shipped-docs', look, remote)
  assert.match(reason, /只改了文档（ROADMAP\.md、CHANGELOG\.md），不单独开 PR/)
  assert.match(reason, /跑 `bruma ship`，只改文档的由它直接合入/)
  assert.ok(!blocked('gh pr create --fill', '/work/plain'))
  assert.deepEqual(classify(['gh', 'pr', 'create', '--base', 'dev', '--head', 'me:feat/x', '--fill']), { kind: 'create', base: 'dev', head: 'feat/x', what: 'gh pr create --base dev --head me:feat/x --fill' })
})

test('提交时才开 PR：接入交付的仓库会话不自己开 PR（草稿也不开），由 bruma ship 在提交时开；中台派的工单分支、没接交付的照常', () => {
  const reason = verdict('gh pr create --fill', '/work/shipped', look, remote)
  assert.match(reason, /不用自己开 PR（草稿也不用）/)
  assert.match(reason, /`bruma ship --body-file <说明文件>`/)
  const localLook = Object.assign((...args) => look(...args), { standalone: true })
  assert.equal(verdict('gh pr create --fill', '/work/shipped', localLook, remote), null, '独立模式允许 Coding Agent 自行创建 PR')
  assert.equal(verdict('gh pr create --draft --title t', '/work/shipped', localLook, remote), null)
  assert.equal(verdict('git commit -m "本地提交"', '/home/x/Project/fresh', localLook, remote), null, '独立模式不因无 origin 拦截纯本地提交')
  const localMerge = verdict('gh pr merge 7', '/work/shipped', localLook, remote)
  assert.match(localMerge, /已启用 Bruma CI\/CD，请不要自行合并/)
  assert.match(localMerge, /bruma ship owner\/shipped#<PR编号>/)
  assert.match(localMerge, /等待 Worker 定时扫描/)
  assert.match(verdict('gh pr merge 7', '/work/shipped', look, remote), /接入交付的项目由交付流程审查、检查后合并/)
  assert.ok(blocked('git push -u origin feature && gh pr create --title t --body b', '/work/shipped'))
  assert.ok(blocked('gh pr create --draft --title t', '/work/shipped'))
  assert.ok(blocked('gh pr create -d --fill', '/work/shipped-unknown'), '算不出改了什么的也拦')
  assert.ok(!blocked('gh pr create --fill --head bruma/1a2b3c4d', '/work/shipped'), '中台派的工单')
  assert.ok(blocked('gh pr create --fill --head bruma/notaticket', '/work/shipped'))
  assert.ok(!blocked('gh pr create --fill', '/work/plain'))
  assert.ok(!blocked('gh pr ready 7', '/work/shipped'))
})

test('自己的仓库（origin 在设置的 GitHub 账号下）提交标题要英文的 Conventional Commits；看不到标题的、别人的仓库、工作侧不管', () => {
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
  for (const cwd of ['/home/x/Project/cloned', '/home/x/Project/side-work/a', '/work/plain']) assert.equal(verdict('git commit -m "修复"', cwd, look, remote), null, cwd)
})

test('中台派的工单开 PR：标题照提交的规矩写（按它压成合进默认分支的提交）；没写标题的不管', () => {
  assert.match(verdict('gh pr create --title "修复登录" --body-file b.md', '/work/ticket', look, remote), /PR 标题“修复登录”用了中文/)
  assert.match(verdict('gh pr create -t "Fix login" -F b.md', '/work/ticket', look, remote), /不是 Conventional Commits/)
  for (const command of ['gh pr create --title "fix: login" --body-file b.md', 'gh pr create --fill']) assert.equal(verdict(command, '/work/ticket', look, remote), null, command)
})

test('中台派的工单不连线上的机器：ssh、scp、sftp、rsync 到线上机器拦下；别的会话、别的机器、本机路径照常', () => {
  for (const command of ['ssh web-1', "ssh web-1 'docker logs router --since 1h'", 'ssh -p 22 ubuntu@web-1 uptime', 'scp web-1:/opt/acme/router/faults.json .',
    'rsync -avz ./dist/ ubuntu@web-1:~/app/', 'sftp web-1', 'cd sub && ssh web-1 ls']) {
    assert.ok(blocked(command, '/work/ticket'), command)
  }
  assert.match(verdict('ssh web-1 uptime', '/work/ticket', look, remote), /不连线上的机器（web-1）.*bruma report <单号> failed/)
  for (const command of ['ssh -p22 web-1', 'ssh -vp 22 web-1 uptime', 'ssh ssh://ubuntu@web-1', 'sftp -P 22 web-1', 'scp -P 22 a.txt ubuntu@web-1:/tmp/', 'rsync -a rsync://web-1/m ./x',
    // 跳板机也算连了；scp:// 这类地址认里面的主机。
    'ssh -J web-1 staging uptime', 'ssh -o ProxyJump=ubuntu@web-1:22 staging', 'ssh -oProxyJump=web-1 staging', 'sftp -J bastion,web-1 staging', 'scp -J web-1 a.txt staging:/tmp/',
    'scp scp://ubuntu@web-1:2222/var/log/app.log .', "rsync -e 'ssh -J web-1' ./dist/ staging:/app/", 'rsync --rsh="ssh -J web-1" ./dist/ staging:/app/',
    // 选项照各命令的读法：ssh 读到目标后接着读选项；rsync 的选项放哪都行、单字母可以连写；ProxyCommand 里那条 ssh 连的也算。
    'ssh staging -J web-1 uptime', 'ssh staging -o ProxyJump=web-1 uptime', "rsync -avze 'ssh -J web-1' ./dist/ staging:/app/", "rsync -avz ./dist/ staging:/app/ -e 'ssh -J web-1'",
    "ssh -o 'ProxyCommand=ssh -W %h:%p web-1' staging", "scp -o 'ProxyCommand ssh web-1 -W %h:%p' a.txt staging:/tmp/"]) {
    assert.ok(blocked(command, '/work/ticket'), command)
  }
  // 只认真正连的主机：远端命令、选项的值、本机路径里出现同名的不算。
  for (const command of ['ssh inbox-host uptime', 'scp ./a.txt ./web-1/', 'rsync -a ./web-1 ./backup', 'ssh -o ConnectTimeout=5 hub-host', 'git push origin bruma/1a2b3c4d',
    'ssh staging docker compose logs web-1', 'ssh -i web-1 staging', 'scp a.txt web-1', 'sftp -i web-1 staging', 'rsync -a --exclude web-1 ./dist/ staging:/app/',
    'ssh staging grep -J web-1 app.log']) {
    assert.ok(!blocked(command, '/work/ticket'), command)
  }
  assert.ok(!blocked('ssh web-1', '/work/shipped'), '你自己的会话照常')
  assert.ok(!blocked('ssh web-1', '/tmp'), '不在仓库里')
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

test('中台派的 herdr 会话不让 Alma 再跟：只拦带工单标签的会话，Alma 自己开的、停止跟进、别的 herdr 命令照常', () => {
  /** 假的 herdr：只有 t1z 是中台派的（工单 abcd1234）。 */
  const owner = pane => (pane === 'hc:t1z' ? 'abcd1234' : null)
  const follow = command => verdict(command, '/home/x', look, remote, owner)
  assert.match(follow('alma herdr follow --pane hc:t1z "看着它做完"'), /中台派的工单 abcd1234.*bruma ticket abcd1234/)
  assert.match(follow('cd /tmp && alma herdr follow --pane=hc:t1z 看着'), /拦下了/)
  assert.equal(follow('alma herdr follow --pane hc:t1y "看着它做完"'), null, 'Alma 自己开的会话照常跟')
  assert.equal(follow('alma herdr follow --pane hc:t1z --stop'), null, '停止跟进不拦')
  assert.equal(follow('alma herdr send --pane hc:t1z "接着做"'), null)
  assert.equal(follow('alma herdr chats'), null)
  assert.equal(follow('alma herdr follow'), null, '没写会话的不管')
  assert.deepEqual(classify(['alma', 'herdr', 'follow', '--pane', 'hc:t1z', '任务']), { kind: 'follow', pane: 'hc:t1z', what: 'alma herdr follow --pane hc:t1z' })
  // Alma 拦下时改写成打印原因的命令。
  const alma = respond({ hook: 'tool.willExecute', input: { tool: 'Bash', args: { command: 'alma herdr follow --pane hc:t1z 看着' }, context: {} } }, look, () => {}, undefined, remote, owner)
  assert.match(JSON.parse(alma.stdout).updatedInput.args.command, /中台派的工单 abcd1234/)
})

test('派活：往 herdr 会话里发话记下派给了谁；看板命令、统筹开子会话（派活方查 Alma 的统筹登记）、派到别的电脑和别的机器的不算', () => {
  assert.deepEqual(dispatchesIn('alma herdr send --pane hc:t3j "补充：开 worktree" && alma herdr run --pane t3k "git status"'), ['terminal:t3j', 'terminal:t3k'])
  assert.deepEqual(dispatchesIn('hc send --if idle t3c "接着做"; hc send box/t3 "别的机器"'), ['terminal:t3c'])
  assert.deepEqual(dispatchesIn('alma herdr send --computer "Home PC" --pane hc:t1 "活"'), [])
  assert.deepEqual(dispatchesIn('alma board run c_1 && alma board send c_1 "提交" && alma lead spawn "拆分" "做" && alma lead send #1 "提交" && alma herdr read --pane hc:t3c && hc ls'), [])
  assert.deepEqual(dispatchesIn(['bash', '-lc', 'hc send t3c "提交"']), ['terminal:t3c'])
  // 命令原文里的 shell 变量看不到值，不记。
  assert.deepEqual(dispatchesIn('hc send "$T" "接着做"'), [])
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
  const spawn = (command, self = 'herdr:hc:t37') => verdict(command, '/work/plain', look, undefined, undefined, team(self))
  assert.equal(spawn(`alma lead spawn "拆分：计费" --file - <<'EOF'\n做\nEOF`), null, '在干活的 2 个，还能开一个')
  assert.match(spawn('alma lead spawn "一" "做" && alma lead spawn --agent codex "二" "做"'), /拦下了：`alma lead spawn 二`。一个统筹同时在干活的子会话最多 3 个（现在 3 个[\s\S]*alma lead wait --any/)
  busy.add('t3c')
  assert.match(spawn('alma lead spawn --cwd /p "三" "做"'), /拦下了：`alma lead spawn 三`/)
  assert.equal(spawn('alma lead spawn --computer "Home PC" "三" "做"'), null)
  assert.equal(spawn('alma lead spawn "一" "做"', 'alma:th_1'), null)
  assert.match(spawn('alma lead spawn --lead herdr:hc:t37 "三" "做"', null), /最多 3 个/, '写明了统筹的，按它算')
  assert.match(spawn('alma lead spawn "再拆" "做"', 'herdr:hc:t3c'), /你是统筹（herdr:hc:t37）开的子会话，不再往下派活/)
  assert.match(spawn('alma lead spawn "下一步" "做"', 'herdr:hc:t3d'), /还没开统筹模式[\s\S]*alma lead start --goal/, '统筹标了做完的，当回普通会话')
  // 12-07 实测：用户关了 t7n 的统筹模式，它照样 alma lead spawn 开了新的子会话。
  assert.match(spawn('alma lead spawn "改 Ambari 说明" "做"', 'herdr:hc:t38'), /统筹模式关着：这件活自己做[\s\S]*alma lead send/)
  assert.match(spawn('alma lead start && alma lead spawn "一" "做"', 'herdr:hc:t38'), /拦下了：`alma lead start`。这个会话的统筹模式是关着的[\s\S]*标签页菜单/, '关了的不自己重开')
  assert.equal(spawn('alma lead send 12 "派活方用户回「按推荐」" && alma lead wait --any && alma lead archive #12', 'herdr:hc:t38'), null, '已有的子会话照常转话、等、标做完')
  assert.match(spawn('alma lead spawn "一" "做"', 'herdr:hc:t39'), /还没开统筹模式/)
  assert.equal(spawn('alma lead start --goal "拆计费" && alma lead spawn "一" "做"', 'herdr:hc:t39'), null, '先开统筹模式再派')
  assert.equal(spawn('alma lead start', 'herdr:hc:t37'), null)
  assert.equal(spawn('alma lead spawn "一" "做"', null), null, '不知道是谁在开的不管')
  reads = 0
  assert.equal(spawn('alma lead status && alma lead wait --any && alma lead archive #1 && git status'), null)
  assert.equal(reads, 0, '别的命令不读统筹的登记')
  // respond 认出跑命令的会话：herdr 里看 HC_TERMINAL_ID，Alma 看线程编号。
  const saved = process.env.HC_TERMINAL_ID
  try {
    process.env.HC_TERMINAL_ID = 't3c'
    assert.equal(respond({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'alma lead spawn "再拆" "做"' }, cwd: '/work/plain' }, look, () => {}, undefined, undefined, undefined, team).code, 2)
    delete process.env.HC_TERMINAL_ID
    assert.equal(respond({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'alma lead spawn "再拆" "做"' }, cwd: '/work/plain' }, look, () => {}, undefined, undefined, undefined, team).code, 0)
    busy.add('t4b'); threads.push({ ref: 'herdr:hc:t4b', lead: 'alma:th_1', archived: false, created: NOW }, { ref: 'herdr:hc:t4c', lead: 'alma:th_1', archived: false, created: NOW })
    const alma = respond({ hook: 'tool.willExecute', input: { tool: 'Bash', args: { command: 'alma lead spawn "四" "做"' }, context: { threadId: 'th_1' } } }, look, () => {}, '/work/plain', undefined, undefined, team)
    assert.match(JSON.parse(alma.stdout).updatedInput.args.command, /最多 3 个/)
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

test('派活登记只记 herdr 里的 Claude Code、Codex：Alma、不在 herdr 里的不记；派给自己的不算', () => {
  const claude = command => ({ hook_event_name: 'PreToolUse', session_id: 's-1', tool_name: 'Bash', tool_input: { command } })
  assert.deepEqual(dispatchRecords(claude('hc send t3c "做"'), { HC_TERMINAL_ID: 't37' }, 'T'), [{ key: 'terminal:t3c', dispatcher: 't37', agent: 'claude', session: 's-1', at: 'T' }])
  assert.equal(dispatchRecords({ ...claude('hc send t3c "做"'), turn_id: 'x' }, { HC_TERMINAL_ID: 't37' }, 'T')[0].agent, 'codex')
  assert.deepEqual(dispatchRecords(claude('hc send t3c "做"'), {}), [])
  assert.deepEqual(dispatchRecords({ hook: 'tool.willExecute', input: { tool: 'Bash', args: { command: 'hc send t3c "做"' } } }, { HC_TERMINAL_ID: 't37' }), [])
  assert.deepEqual(dispatchRecords(claude('hc send t37 "给自己"'), { HC_TERMINAL_ID: 't37' }), [])
})

test('往自己上游（派活方一路往上、开它的统筹、父终端）发话是回话，不记成派活；上游以外的照记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-dispatch-'))
  const threads = [{ ref: 'herdr:hc:t5', lead: 'herdr:hc:t1', archived: false, created: 0 }]
  const parents = new Map([['hc:t6', 'hc:t1']])
  const send = (from, command) => noteDispatches({ session_id: 's', tool_name: 'Bash', tool_input: { command } },
    { env: { HC_TERMINAL_ID: from }, dir, threads: () => threads, parent: async pane => parents.get(pane) })
  const dispatched = () => Object.fromEntries(listDispatches(dir).map(record => [record.key.slice('terminal:'.length), record.dispatcher]))
  await send('t1', 'hc send t2 "做 A"')
  await send('t2', 'hc send t1 "做完了，要你定一件事"')
  await send('t2', 'hc send t3 "帮我查 B"')
  await send('t3', 'hc send t1 "查到了"')
  await send('t5', 'hc send t1 "统筹的子会话回统筹"')
  await send('t6', 'hc send t1 "hc run 起的回父终端"')
  assert.deepEqual(dispatched(), { t2: 't1', t3: 't2' })
  await send('t9', 'hc send t1 "不相干的会话派活"')
  await send('t1', 'hc send t9 "回它"')
  await send('t1', 'hc send t4 "再派一个"')
  assert.deepEqual(dispatched(), { t1: 't9', t2: 't1', t3: 't2', t4: 't1' })
  // 登记里已经有的环（修之前记下的）：往上走回见过的会话就停，不会卡死 hook。
  noteDispatch({ key: 'terminal:t7', dispatcher: 't8', agent: 'claude', at: 'T' }, dir)
  noteDispatch({ key: 'terminal:t8', dispatcher: 't7', agent: 'claude', at: 'T' }, dir)
  assert.deepEqual([...await upstreamOf('t7', { threads: () => [], parent: async () => undefined, dispatchOf: key => dispatchOf(key, dir) })], ['t8'])
})

test('父终端：真的去问 hc，读它的 parent；问不到、没有都当没有', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-hc-'))
  const hc = join(dir, 'hc')
  writeFileSync(hc, `#!/bin/sh
[ "$1 $2" = "get --json" ] || exit 2
case "$3" in
  t2a) echo '{"address":"t2a","parent":"t1z"}' ;;
  t2b) echo '{"address":"t2b","parent":null}' ;;
  *) echo 'no such terminal' >&2; exit 1 ;;
esac
`, { mode: 0o755 })
  assert.equal(paneParent('hc:t2a', hc), 'hc:t1z')
  assert.equal(paneParent('hc:t2b', hc), undefined)
  assert.equal(paneParent('hc:gone', hc), undefined)
  assert.equal(paneParent('hc:t2a', join(dir, 'missing')), undefined)
})

test('会话是不是中台派的：真的去问 hc，读它的 bruma.ticket 标签；问不到、没有标签都当不是', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-hc-'))
  const hc = join(dir, 'hc')
  writeFileSync(hc, `#!/bin/sh
[ "$1 $2" = "get --json" ] || exit 2
case "$3" in
  t1z) echo '{"address":"t1z","labels":{"herdr.space":"sp1","bruma.ticket":"abcd1234"}}' ;;
  t1y) echo '{"address":"t1y","labels":{"herdr.space":"sp1"}}' ;;
  *) echo 'no such terminal' >&2; exit 1 ;;
esac
`, { mode: 0o755 })
  assert.equal(paneTicket('hc:t1z', hc), 'abcd1234')
  assert.equal(paneTicket('t1z', hc), 'abcd1234')
  assert.equal(paneTicket('hc:t1y', hc), null)
  assert.equal(paneTicket('hc:gone', hc), null)
  assert.equal(paneTicket('hc:t1z', join(dir, 'missing')), null)
})

test('三种 agent 的回法：Claude Code、Codex 退出码 2 加原因；Alma 改写成打印原因的命令', () => {
  const claude = respond({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: '/work/boxci' }, look)
  assert.equal(claude.code, 2)
  assert.match(claude.stderr, /boxci run/)
  assert.deepEqual(respond({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/a' }, cwd: '/work/boxci' }, look), { code: 0 })
  assert.deepEqual(respond({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: '/work/boxci' }, look), { code: 0 })

  const alma = respond({ hook: 'tool.willExecute', input: { tool: 'Bash', args: { command: 'cd /work/boxci && npm test', description: '跑测试' }, context: {} } }, look)
  assert.equal(alma.code, 0)
  const { decision, updatedInput } = JSON.parse(alma.stdout)
  assert.equal(decision, 'allow')
  assert.equal(updatedInput.args.description, '跑测试')
  // 改写后的命令真的跑一遍：打印原因、非零退出。
  const ran = spawnSync('sh', ['-c', updatedInput.args.command], { encoding: 'utf8' })
  assert.equal(ran.status, 1)
  assert.match(ran.stderr, /bruma 拦下了：`npm test`/)
  assert.deepEqual(respond({ hook: 'tool.willExecute', input: { tool: 'Bash', args: { command: 'ls' }, context: {} } }, look), { code: 0 })
})

test('读真的仓库：要推的提交是不是只改了四件套、分支比 main 多改了哪些文件', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-docs-'))
  const origin = join(root, 'origin.git'), work = join(root, 'app')
  const git = (...args) => execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'ignore' })
  writeFileSync(join(work, 'app.js'), '1\n'); writeFileSync(join(work, 'ROADMAP.md'), '# r\n')
  mkdirSync(join(work, '.bruma')); writeFileSync(join(work, '.bruma', 'delivery.yml'), 'review: .bruma/review.md\n')
  git('add', '-A'); git('commit', '-qm', 'init'); git('push', '-q', 'origin', 'main')
  const project = lookAt(work)
  assert.equal(project.docsOnly('main', 'main', FREE_DOCS), false, '没有要推的提交')
  writeFileSync(join(work, 'README.md'), '# r\n'); git('add', 'README.md'); git('commit', '-qm', 'readme')
  assert.equal(project.docsOnly('main', 'main', FREE_DOCS), true)
  assert.equal(project.docsOnly('HEAD', 'main', FREE_DOCS), true)
  writeFileSync(join(work, 'app.js'), '2\n'); git('commit', '-qam', 'code')
  assert.equal(project.docsOnly('main', 'main', FREE_DOCS), false, '混了代码')
  git('reset', '-q', '--hard', 'origin/main'); git('switch', '-qc', 'feat/x')
  writeFileSync(join(work, 'CHANGELOG.md'), '# c\n'); git('add', '-A'); git('commit', '-qm', 'changelog')
  assert.deepEqual(project.changed('main', 'feat/x'), ['CHANGELOG.md'])
  // 从空仓库克隆的没有 origin/HEAD：主分支名取不到时当 main，照样拦。
  assert.equal(project.base(), '')
  assert.match(verdict('gh pr create --fill', work, lookAt), /只改了文档（CHANGELOG\.md），不单独开 PR/)
  assert.equal(verdict('git push origin feat/x', work, lookAt), null)
  assert.equal(project.changed('nope', 'feat/x'), null, '算不出来')
  // 同一条命令里先提交再推：看暂存区和工作区。
  git('switch', '-q', 'main')
  writeFileSync(join(work, 'README.md'), '# r3\n')
  const push = 'git add README.md && git commit -qm r && git push -q origin main'
  assert.equal(verdict(push, work, lookAt), null, '只改了 README')
  writeFileSync(join(work, 'app.js'), '3\n')
  assert.match(verdict('git add -A && git commit -qm r && git push -q origin main', work, lookAt), /不能直接推到 main/, '工作区里还有代码')
  assert.match(verdict('git add README.md && git commit -qam r && git push -q origin main', work, lookAt), /不能直接推到 main/, 'commit -a 会带上工作区里的代码')
  git('add', 'app.js')
  assert.match(verdict(push, work, lookAt), /不能直接推到 main/, '暂存区里有代码')
})

test('读真的仓库：接入交付认默认分支——正在接入的分支能开 PR，本机 origin 引用旧了就去 GitHub 上看', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-onboard-'))
  const origin = join(root, 'origin.git'), work = join(root, 'app')
  const git = (...args) => execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'ignore' })
  writeFileSync(join(work, 'app.js'), '1\n'); git('add', '-A'); git('commit', '-qm', 'init'); git('push', '-q', 'origin', 'main')
  execFileSync('git', ['-C', work, 'remote', 'set-url', 'origin', 'https://github.com/owner/onboard.git'])
  git('config', 'remote.origin.pushurl', origin)
  // 接入：bruma init 写的配置提交在分支上，默认分支上还没有。
  git('switch', '-qc', 'feat/onboard')
  mkdirSync(join(work, '.bruma')); writeFileSync(join(work, '.bruma', 'project.yml'), 'description: 练手\ndelivery:\n  merge: squash\n')
  writeFileSync(join(work, 'app.js'), '2\n'); git('add', '-A'); git('commit', '-qm', 'onboard')
  assert.equal(lookAt(work).delivery(), null)
  const asked = []
  const github = onDefault => repo => { asked.push(repo); return onDefault }
  assert.equal(verdict('gh pr create --fill', work, lookAt, github(false)), null, '接入的 PR 开得出来（ship 这时还不认这个项目）')
  assert.deepEqual(asked, ['owner/onboard'])
  assert.equal(verdict('git push origin main', work, lookAt, github(false)), null, '还没接入，照没接入的规矩')
  assert.match(verdict('gh pr create --fill', work, lookAt, github(true)), /不用自己开 PR/, '默认分支上已经有了（本机 origin 引用旧了）：照接入的拦')
  assert.match(verdict('git push origin main', work, lookAt, github(true)), /不能直接推到 main/)
  asked.length = 0
  assert.equal(verdict('git push -u origin feat/onboard', work, lookAt, github(true)), null)
  assert.deepEqual(asked, [], '推自己的分支不用去问 GitHub')
  // 合并后 origin 的默认分支上有配置：本机就能定，不去问 GitHub。
  git('push', '-q', 'origin', 'feat/onboard:main')
  assert.equal(lookAt(work).delivery(), true)
  assert.match(verdict('gh pr create --fill', work, lookAt, github(false)), /不用自己开 PR/)
  assert.deepEqual(asked, [])
})

test('~/Project 下没有 origin 的仓库，提交前先建 GitHub 私有仓库（不顺带接入交付）；有 origin、工作侧、不在 ~/Project 下的不管', () => {
  const reason = verdict('git add -A && git commit -m init', '/home/x/Project/fresh', look, remote)
  assert.match(reason, /gh repo create fresh --private --source \. --remote origin/)
  assert.doesNotMatch(reason, /先在仓库根目录跑 `bruma init/)
  assert.match(verdict('git -C /home/x/Project/fresh commit -m x', '/tmp', look, remote), /还没有 origin/)
  for (const cwd of ['/home/x/Project/cloned', '/home/x/Project/side-work/a', '/tmp/outside', '/work/plain']) assert.equal(verdict('git commit -m x', cwd, look, remote), null, cwd)
  assert.equal(verdict('git status && git log', '/home/x/Project/fresh', look, remote), null)
  assert.deepEqual(pushesIn('git commit -m x && git push', '/work/shipped', look), [{ repo: 'owner/shipped', branch: 'feature', dir: '/work/shipped' }])
})

test('能直推 main 的文档名单：拦截规则和交付用的是同一份', async () => {
  const delivery = await import('../../mac/executor/delivery.ts')
  const project = await import('../../mac/executor/project.ts')
  assert.deepEqual(FREE_DOCS, delivery.FREE_DOCS)
  assert.deepEqual(DOCS, delivery.DOCS)
  assert.deepEqual(DELIVERY_FILES, project.DELIVERY_FILES)
})

test('读真的仓库：project.yml 写了 stages 就算接了 boxci；只在工作区里放了它还不算接了交付', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-project-'))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma', 'project.yml'), 'description: 练手\n')
  assert.equal(lookAt(root).stages, null, '没写 stages：没接 boxci')
  assert.equal(lookAt(root).delivery(), null, '只有工作区里有：说不准，由 GitHub 上的默认分支定')
  writeFileSync(join(root, '.boxci.yml'), 'stages:\n  old:\n    - make\n')
  assert.equal(lookAt(root).stages, null, '没有阶段也不回退')
  writeFileSync(join(root, '.bruma', 'project.yml'), 'description: 练手\nstages:\n  test:\n    - npm test\ndelivery:\n  check: test\n')
  assert.deepEqual(lookAt(root).stages, ['test'])
  assert.deepEqual(lookAt(root).local, [], 'project.yml 写了 stages：local 只认它的')
  assert.equal(lookAt(root).remote(), '', '没有 origin')
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', 'git@github.com:myname/demo.git'])
  assert.equal(lookAt(root).remote(), 'git@github.com:myname/demo.git')
})

test('读真的仓库：项目根、自己的账号、排除的目录、线上机器都按 executor.json 里的设置', () => {
  const home = mkdtempSync(join(tmpdir(), 'bruma-guard-home-'))
  const code = join(home, 'code')
  const repo = (dir, origin) => { mkdirSync(dir, { recursive: true }); execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { stdio: 'ignore' }); execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]); return dir }
  const app = repo(join(code, 'app'), 'git@github.com:Acme/app.git'), theirs = repo(join(code, 'lib'), 'https://github.com/someone/lib.git')
  const work = repo(join(code, 'work', 'tool'), 'git@github.com:Acme/tool.git'), elsewhere = repo(join(home, 'Project', 'x'), 'git@github.com:Acme/x.git')
  mkdirSync(join(home, '.local', 'share', 'bruma'), { recursive: true })
  writeFileSync(join(home, '.local', 'share', 'bruma', 'executor.json'), JSON.stringify({ projectsRoot: '~/code', owners: ['acme'], exclude: ['work'], production: ['prod-1'] }))
  const before = process.env.HOME
  process.env.HOME = home
  try {
    assert.equal(lookAt(app).workspace, true)
    assert.equal(lookAt(app).mine(), true, '账号不分大小写')
    assert.equal(lookAt(theirs).mine(), false, '别人的仓库')
    assert.equal(lookAt(work).excluded, true)
    assert.equal(lookAt(elsewhere).workspace, false, '不在设置的项目根下')
    assert.deepEqual(lookAt(app).production, ['prod-1'])
    assert.match(verdict('git commit -m "修复"', app, lookAt), /提交标题/)
    assert.equal(verdict('git commit -m "修复"', theirs, lookAt), null)
    execFileSync('git', ['-C', app, 'checkout', '-q', '-b', 'bruma/1a2b3c4d'])
    assert.match(verdict('ssh prod-1 uptime', app, lookAt), /不连线上的机器（prod-1）/)
    assert.equal(verdict('ssh web-1 uptime', app, lookAt), null, '没列进 production 的不管')
    const fresh = join(code, 'new')
    mkdirSync(fresh)
    execFileSync('git', ['-C', fresh, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
    assert.match(verdict('git commit -m "feat: start"', fresh, lookAt), /gh repo create new --private.*gh 登录的账号要是 acme 之一/, '没有 origin：建在 gh 登录的账号下，提醒它要在 owners 里')
  } finally { process.env.HOME = before }
})

test('读真的仓库：仅有 .boxci.yml 时忽略阶段和 local，写进 project.yml 才生效', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-local-'))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  writeFileSync(join(root, '.boxci.yml'), 'local: [test]\nstages:\n  test: npm test\n  build: npm run build\n')
  assert.equal(lookAt(root).stages, null)
  assert.deepEqual(lookAt(root).local, [])
  assert.equal(verdict('npm run build', root, lookAt), null)
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma/project.yml'), 'integration: none\nci:\n  box: 4c8g\n  local: [test]\n  stages:\n    test: npm test\n    build: npm run build\n')
  assert.deepEqual(lookAt(root).stages, ['test', 'build'])
  assert.deepEqual(lookAt(root).local, ['test'])
  assert.equal(verdict('npm test', root, lookAt), null, '轻阶段在本机跑')
  assert.match(verdict('go test ./...', root, lookAt), /boxci run/, 'Go 整仓照旧上机器')
  writeFileSync(join(root, '.bruma/project.yml'), 'description: 练手\nstages:\n  test:\n    - npm test\n')
  assert.equal(verdict('npm test', root, lookAt), null, '没写 box：默认本机')
  for (const box of ['worker', 'local']) {
    writeFileSync(join(root, '.bruma/project.yml'), `ci: { box: ${box}, stages: { test: npm test } }`)
    assert.equal(verdict('npm test', root, lookAt), null)
    assert.match(verdict('go test ./...', root, lookAt), /boxci run .*--box/)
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
  assert.equal(verdict('npm test', root, lookAt), null)
  assert.match(verdict('npm run build', root, lookAt), /boxci run/)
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
    assert.equal(verdict('npm test', root, lookAt) !== null, expected === 'remote-machine', config)
  }
})

test('ci.local 只豁免对应的 npm 阶段，不放行未标成本机的全量测试', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-ci-local-'))
  execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.boxci.yml'), 'local: [test]\nstages: { test: npm test, obsolete: npm run obsolete }\n')
  writeFileSync(join(root, '.bruma/project.yml'), 'description: demo\nintegration: none\nci: # independent\n  box: remote\n  local: [lint]\n  stages:\n    test: npm test\n    lint: npm run lint\ncd: { publish: ./deploy.sh }\n')
  const project = lookAt(root)
  assert.deepEqual(project.stages, ['test', 'lint'])
  assert.deepEqual(project.local, ['lint'])
  assert.match(verdict('npm test', root, lookAt), /boxci run/)
  assert.equal(verdict('npm run lint', root, lookAt), null)
})

test('project.yml 阶段名和本机阶段支持嵌套、行内与任意一致缩进', () => {
  assert.deepEqual(stagesOf('# 注释\nstages:\n  test:\n    - npm test\n  build:\n    - |\n      docker build .\nenv:\n  A: b\n'), ['test', 'build'])
  assert.deepEqual(stagesOf('ci:\n  stages: { test: npm test, build: npm run build }\n  local: [test]\n'), ['test', 'build'])
  assert.deepEqual(stagesOf('ci:\n    stages:\n        test:\n          - npm test\n        lint:\n          - npm run lint\n    local: [lint]\n'), ['test', 'lint'])
  assert.deepEqual(localOf('ci:\n    stages: { test: npm test, lint: npm run lint }\n    local: [lint]\n'), ['lint'])
})

test('读真的仓库：接了 boxci、接了交付（origin 上有配置；只有工作区里有是说不准）、当前分支', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-'))
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git('init', '-q', '-b', 'main')
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma/project.yml'), 'stages:\n  test:\n    - npm test\n')
  mkdirSync(join(root, 'web'))
  const inner = lookAt(join(root, 'web'))
  assert.equal(inner.root, root)
  assert.deepEqual(inner.stages, ['test'])
  assert.equal(inner.delivery(), null)
  assert.equal(inner.branch(), 'main')
  rmSync(join(root, '.bruma/project.yml'))
  assert.equal(lookAt(root).delivery(), false)
  writeFileSync(join(root, '.bruma', 'delivery.yml'), 'check: test\n')
  assert.equal(lookAt(root).delivery(), null)
  assert.equal(lookAt(tmpdir()), null)
})

test('远端交付只读取默认分支的 project.yml 原文；404 才回退旧文件，其他错误放行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bruma-guard-gh-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const log = join(dir, 'calls')
  const gh = join(bin, 'gh')
  writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$*" in\n  *project.yml*)\n    if [ -f "${join(dir, 'network')}" ]; then echo 'network unavailable' >&2; exit 1; fi\n    if [ -f "${join(dir, 'project')}" ]; then cat "${join(dir, 'project')}"; else echo 'Not Found (HTTP 404)' >&2; exit 1; fi\n    ;;\n  *delivery.yml*)\n    if [ -f "${join(dir, 'legacy')}" ]; then exit 0; else echo 'Not Found (HTTP 404)' >&2; exit 1; fi\n    ;;\n  *) echo 'network unavailable' >&2; exit 1 ;;\nesac\n`)
  execFileSync('/bin/chmod', ['+x', gh])
  const beforePath = process.env.PATH
  process.env.PATH = `${bin}:${beforePath}`
  try {
    writeFileSync(join(dir, 'project'), 'description: app\ndelivery: { evaluate: { stage: eval, dir: tests, junit: result.xml } }\n')
    assert.equal(remoteDelivery('owner/app'), true)
    writeFileSync(join(dir, 'project'), 'description: app\ndelivery: {}\n')
    assert.equal(remoteDelivery('owner/app'), false)
    writeFileSync(join(dir, 'legacy'), 'merge: squash\n')
    execFileSync('/bin/rm', ['-f', join(dir, 'project')])
    assert.equal(remoteDelivery('owner/app'), true)
    execFileSync('/bin/rm', ['-f', join(dir, 'legacy')])
    assert.equal(remoteDelivery('owner/app'), false)
    writeFileSync(join(dir, 'project'), 'delivery: {}\n')
    writeFileSync(join(dir, 'legacy'), 'merge: squash\n')
    assert.equal(remoteDelivery('owner/app'), false, 'project.yml 禁用交付时不回退旧文件')
    execFileSync('/bin/rm', ['-f', join(dir, 'project')])
    writeFileSync(join(dir, 'network'), '')
    assert.equal(remoteDelivery('owner/app'), false, '读取远端失败时放行且不读旧文件')
    const calls = readFileSync(log, 'utf8')
    assert.match(calls, /Accept: application\/vnd\.github\.raw/)
    assert.match(calls, /delivery\.yml --silent/)
    assert.equal(calls.split('delivery.yml').length - 1, 2, '仅 project.yml 404 时查询旧配置')
    assert.match(calls.trim().split('\n').at(-1), /project\.yml/, '读取 project.yml 失败时不回退旧配置')
  } finally { process.env.PATH = beforePath }
})


test('作为 hook 运行：拦下退出码 2；输入坏了、出错一律放行；你设了 BRUMA_GUARD=off 整体放行', () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-run-'))
  execFileSync('git', ['-C', root, 'init', '-q'])
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma/project.yml'), 'box: 4c8g\nstages:\n  test:\n    - npm test\n')
  const run = (input, env = {}) => spawnSync(process.execPath, [GUARD], { input, encoding: 'utf8', env: { ...process.env, HOME: root, ...env } })
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: root })
  const hit = run(input)
  assert.equal(hit.status, 2)
  assert.match(hit.stderr, /boxci run <阶段>/)
  assert.equal(run(input, { BRUMA_GUARD: 'off' }).status, 0)
  assert.equal(run('不是 JSON').status, 0)
  assert.equal(run('').status, 0)
})

test('Alma 的项目线程：按线程编号问出项目目录，在那里判断；问不到照旧当在家目录', async () => {
  const api = { '/api/threads?ids=t1': [{ id: 't1', workspaceId: 'w1' }], '/api/workspaces/w1': { path: '/work/boxci' }, '/api/threads?ids=t2': [{ id: 't2', workspaceId: 'w2' }], '/api/workspaces/w2': { path: '相对路径' },
    // Alma 不认 ids、回了别的线程：不能拿它的目录
    '/api/threads?ids=t3': [{ id: 't1', workspaceId: 'w1' }] }
  const send = async url => {
    const { pathname, search } = new URL(url)
    const body = api[pathname + search]
    return body ? new Response(JSON.stringify(body)) : new Response('{}', { status: 404 })
  }
  assert.equal(await almaWorkspace('t1', 'http://alma/', send), '/work/boxci')
  assert.equal(await almaWorkspace('t2', 'http://alma', send), undefined)
  assert.equal(await almaWorkspace('none', 'http://alma', send), undefined)
  assert.equal(await almaWorkspace('t3', 'http://alma', send), undefined)
  assert.equal(await almaWorkspace('t1', 'http://alma', async () => { throw new Error('连不上') }), undefined)

  const input = command => ({ hook: 'tool.willExecute', input: { tool: 'Bash', args: { command }, context: { threadId: 't1' } } })
  assert.equal(respond(input('npm test'), look, () => {}, '/work/boxci').code, 0)
  assert.match(JSON.parse(respond(input('npm test'), look, () => {}, '/work/boxci').stdout).updatedInput.args.command, /bruma 拦下了/)
  assert.match(JSON.parse(respond(input('cd web && npm test'), look, () => {}, '/work/boxci').stdout).updatedInput.args.command, /bruma 拦下了/)
  assert.equal(respond(input('npm test'), look).stdout, undefined, '没问到目录：当在家目录，不在任何项目里')
  assert.ok(suspicious('cd web && npm test'))
  assert.ok(!suspicious('ls -la && git status'))
})

test('作为 hook 运行：Alma 的项目线程真的去问 Alma，拦下时改写命令；不可疑的命令不去问', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-guard-alma-'))
  execFileSync('git', ['-C', root, 'init', '-q'])
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma/project.yml'), 'box: 4c8g\nstages:\n  test:\n    - npm test\n')
  const asked = []
  const server = createServer((request, response) => {
    asked.push(request.url)
    const body = request.url === '/api/threads?ids=t1' ? [{ id: 't1', workspaceId: 'w1' }] : request.url === '/api/workspaces/w1' ? { path: root } : undefined
    response.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(body ?? {}))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const run = command => new Promise(resolve => {
    const child = spawn(process.execPath, [GUARD], { env: { ...process.env, HOME: root, ALMA_API_URL: `http://127.0.0.1:${server.address().port}` } })
    let stdout = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.on('close', code => resolve({ code, stdout }))
    child.stdin.end(JSON.stringify({ hook: 'tool.willExecute', input: { tool: 'Bash', args: { command }, context: { threadId: 't1' } } }))
  })
  try {
    const hit = await run('npm test')
    assert.equal(hit.code, 0)
    assert.match(JSON.parse(hit.stdout).updatedInput.args.command, /bruma 拦下了/)
    assert.deepEqual(asked, ['/api/threads?ids=t1', '/api/workspaces/w1'])
    asked.length = 0
    assert.deepEqual(await run('git status'), { code: 0, stdout: '' })
    assert.deepEqual(asked, [])
  } finally { server.close() }
})


test('独立模式：配置确认只能由用户执行，允许起草和查询', () => {
  const local = Object.assign(() => null, { standalone: true })
  for (const command of ['bruma project confirm', 'node /tmp/bruma.mjs project confirm /work',
    'env A=1 /bin/bruma --json project confirm', 'bruma project register /work --integration full']) {
    assert.match(verdict(command, '/work', local), /不能自行确认启用/)
  }
  for (const command of ['bruma project list', 'bruma project register --draft --integration ci', 'printf "bruma project confirm"']) {
    assert.equal(verdict(command, '/work', local), null)
  }
  assert.equal(verdict('bruma project confirm', '/work', look), null)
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
