import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { UsageError, configFile, loadConfig, parseResult, planSteps, renderRoom, renderScript, summarize, validateConfig } from '../../mac/cli/boxci.mjs'

test('配置：单条命令和命令列表都接受，env 的值转成字符串', () => {
  const config = validateConfig({ env: { N: 2 }, stages: { test: 'go test ./...', build: ['a', 'b'] } })
  assert.deepEqual(config, { env: { N: '2' }, stages: { test: ['go test ./...'], build: ['a', 'b'] }, local: [] })
})

test('配置：写错的地方直接报出来', () => {
  const bad = [
    [{ stages: { test: 'x' }, stage: {} }, /不认识的键 stage/],
    [{ stages: {} }, /至少要有一个阶段/],
    [{ stages: { test: [] } }, /非空命令/],
    [{ stages: { test: ['ok', ' '] } }, /非空命令/],
    [{ stages: { 'a b': 'x' } }, /阶段名/],
    [{ name: '../etc', stages: { test: 'x' } }, /name/],
    [{ env: { OUT: '/tmp' }, stages: { test: 'x' } }, /不能覆盖 OUT/],
    [{ env: { '1A': 'x' }, stages: { test: 'x' } }, /变量名/],
    [[], /键值结构/],
  ]
  for (const [raw, pattern] of bad) assert.throws(() => validateConfig(raw), error => error instanceof UsageError && pattern.test(error.message))
})

test('配置文件：project.yml 用 stages 或 ci 声明 BoxCI 阶段', () => {
  const root = mkdtempSync(join(tmpdir(), 'boxci-project-'))
  try {
    writeFileSync(join(root, '.boxci.yml'), 'stages:\n  test: old\n')
    assert.throws(() => loadConfig(configFile(root)), /找不到配置文件 .*\.bruma\/project\.yml/)
    assert.throws(() => loadConfig(join(root, '.boxci.yml')), /\.bruma\/project\.yml/)
    mkdirSync(join(root, '.bruma'))
    writeFileSync(join(root, '.bruma', 'project.yml'), 'description: 练手\ndelivery:\n  merge: squash\n')
    assert.throws(() => loadConfig(configFile(root)), /\.bruma\/project\.yml.*stages/)
    writeFileSync(join(root, '.bruma', 'project.yml'), 'description: 练手\nname: demo\nenv:\n  N: 1\nstages:\n  test: new\ndelivery:\n  check: test\n')
    assert.equal(configFile(root), join(root, '.bruma', 'project.yml'))
    assert.deepEqual(loadConfig(configFile(root)), { name: 'demo', env: { N: '1' }, stages: { test: ['new'] }, local: [] })
    writeFileSync(join(root, '.bruma', 'project.yml'), 'description: 练手\nname: demo\nci:\n  stages: { test: npm test }\n')
    assert.equal(configFile(root), join(root, '.bruma', 'project.yml'))
    assert.deepEqual(loadConfig(configFile(root)), { name: 'demo', env: {}, stages: { test: ['npm test'] }, local: [] })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('排步骤：按给出的顺序展开，重复的阶段只跑一次，未知阶段报错', () => {
  const config = validateConfig({ stages: { test: 't', build: ['b1', 'b2'] } })
  assert.deepEqual(planSteps(config, ['build', 'test', 'build']), [
    { stage: 'build', index: 1, command: 'b1' }, { stage: 'build', index: 2, command: 'b2' }, { stage: 'test', index: 1, command: 't' },
  ])
  assert.throws(() => planSteps(config, ['lint']), /没有阶段 lint/)
  assert.throws(() => planSteps(config, []), /至少一个阶段/)
})

// 把生成的脚本真的用 bash 跑一遍，目录换成临时目录
function runScript(options) {
  const dir = mkdtempSync(join(tmpdir(), 'boxci-test-'))
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'hello.txt'), 'hello\n')
  writeFileSync(join(dir, 'run.sh'), renderScript({ dir, commit: 'abc1234', version: 'v1.2.3', ...options }))
  const run = spawnSync('bash', [join(dir, 'run.sh')], { encoding: 'utf8' })
  const results = parseResult(readFileSync(join(dir, 'result.tsv'), 'utf8'))
  return { dir, run, results, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('生成的脚本：在源码目录里按顺序执行，变量可用，产物写进 OUT', () => {
  const { dir, run, results, cleanup } = runScript({
    env: { GREETING: "it's \"quoted\" $HOME" },
    steps: [
      { stage: 'test', index: 1, command: 'cat hello.txt > "$OUT/copy.txt"' },
      { stage: 'build', index: 1, command: 'printf \'%s|%s|%s|%s\' "$COMMIT" "${VERSION#v}" "$CI" "$GREETING" > "$OUT/vars.txt"' },
    ],
  })
  try {
    assert.equal(run.status, 0, run.stderr)
    assert.equal(readFileSync(join(dir, 'out', 'copy.txt'), 'utf8'), 'hello\n')
    assert.equal(readFileSync(join(dir, 'out', 'vars.txt'), 'utf8'), 'abc1234|1.2.3|1|it\'s "quoted" $HOME')
    assert.deepEqual(results.map(({ stage, index, code }) => [stage, index, code]), [['test', 1, 0], ['build', 1, 0]])
    assert.match(run.stdout, /::boxci:: start test 1\n[\s\S]*::boxci:: end build 1 0 \d+/)
  } finally { cleanup() }
})

test('生成的脚本：一步失败就停，退出码传出来，后面的步骤不跑', () => {
  const { dir, run, results, cleanup } = runScript({
    steps: [
      { stage: 'test', index: 1, command: 'true' },
      { stage: 'test', index: 2, command: 'false | cat\necho unreachable > "$OUT/no.txt"' },
      { stage: 'build', index: 1, command: 'echo built > "$OUT/built.txt"' },
    ],
  })
  try {
    assert.equal(run.status, 1)
    assert.deepEqual(results.map(({ index, code }) => [index, code]), [[1, 0], [2, 1]])
    assert.equal(existsSync(join(dir, 'out', 'no.txt')), false, '管道里的失败要让这一步停下')
    assert.equal(existsSync(join(dir, 'out', 'built.txt')), false)
  } finally { cleanup() }
})

test('生成的脚本：命令不会吃掉后面步骤的内容', () => {
  const { run, results, cleanup } = runScript({
    steps: [{ stage: 'a', index: 1, command: 'cat' }, { stage: 'a', index: 2, command: 'echo second' }],
  })
  try {
    assert.equal(run.status, 0, run.stderr)
    assert.equal(results.length, 2)
    assert.match(run.stdout, /second/)
  } finally { cleanup() }
})

test('汇总：没跑到的步骤标成 skipped，全部成功才算通过', () => {
  const steps = [{ stage: 't', index: 1, command: 'a' }, { stage: 't', index: 2, command: 'b' }, { stage: 'b', index: 1, command: 'c' }]
  const failed = summarize(steps, parseResult('t\t1\t0\t3\nt\t2\t2\t5\n'))
  assert.equal(failed.ok, false)
  assert.deepEqual(failed.steps.map(step => step.status), ['ok', 'failed', 'skipped'])
  assert.equal(summarize(steps, parseResult('t\t1\t0\t3\nt\t2\t0\t5\nb\t1\t0\t9\n')).ok, true)
  assert.equal(summarize(steps, []).ok, false)
})

// ---- 轻阶段在本机跑 ----

test('box 默认本机；指定远端后，只有全为 local 的阶段才在本机跑', async () => {
  const { runsLocally } = await import('../../mac/cli/boxci.mjs')
  const config = validateConfig({ box: '4c8g', stages: { test: ['npm test'], build: ['make'] }, local: ['test'] })
  assert.deepEqual(config.local, ['test'])
  assert.equal(runsLocally(config, ['test']), true)
  assert.equal(runsLocally(config, ['test', 'build']), false, '有一个没声明就整轮上机器')
  assert.equal(runsLocally(config, []), false)
  assert.equal(runsLocally(config, ['build']), false)
  for (const box of [undefined, 'worker', 'local']) {
    assert.equal(runsLocally(validateConfig({ box, stages: config.stages }), ['test', 'build']), true)
  }
  assert.throws(() => validateConfig({ box: 'bad name', stages: config.stages }), /box/)
  assert.throws(() => validateConfig({ stages: { test: ['npm test'] }, local: ['lint'] }), /local 里的 lint 不是 stages 里的阶段/)
})

test('命令行 --box 覆盖项目机器和 local；BOXCI_BOX 不改变执行位置', t => {
  const root = mkdtempSync(join(tmpdir(), 'boxci-target-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const opts = { cwd: root, encoding: 'utf8', env: { PATH: `${root}:/usr/bin:/bin`, HOME: root, BOXCI_BOX: 'unused' } }
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], opts)
    assert.equal(result.status, 0, result.stderr)
  }
  git('init', '-q'); git('commit', '--allow-empty', '-qm', 'init')
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, 'instabox'), '#!/bin/sh\necho "fake $*" >&2\nexit 1\n', { mode: 0o755 })
  const config = options => writeFileSync(join(root, '.bruma/project.yml'), JSON.stringify({ name: 'demo', ci: {
    stages: { test: 'test ! -e instabox', build: 'test ! -e instabox' }, ...options } }))
  const run = (...args) => spawnSync(process.execPath, [new URL('../../bin/boxci.mjs', import.meta.url).pathname, 'run', ...args], opts)
  const local = (...args) => {
    const result = run(...args)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /在本机：全部通过/)
  }
  const remote = (name, ...args) => {
    const result = run(...args)
    assert.equal(result.status, 75, result.stderr)
    assert.ok(result.stderr.includes(`fake get ${name} --json`), result.stderr)
  }
  config({}); local('test', 'build'); remote('4c8g', 'test', '--box', '4c8g')
  config({ box: '4c8g' }); remote('4c8g', 'test'); local('test', '--box', 'worker'); local('test', '--box', 'local')
  config({ box: 'other', local: ['test'] }); local('test'); remote('4c8g', 'test', '--box', '4c8g')
  remote('other', 'build'); remote('other', 'test', 'build')
})

test('真跑一遍：声明了 local 的阶段在本机临时目录里跑已提交的代码，不碰 instabox；产物和结果照旧记下', async () => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const CLI = new URL('../../bin/boxci.mjs', import.meta.url).pathname
  const root = mkdtempSync(join(tmpdir(), 'boxci-local-'))
  const home = mkdtempSync(join(tmpdir(), 'boxci-home-'))
  const git = (...args) => { const out = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' }); assert.equal(out.status, 0, out.stderr); return out.stdout.trim() }
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma', 'project.yml'), [
    'description: 试本机跑', 'name: demo', 'env: { GREETING: hi }', 'box: 4c8g', 'local: [test, broken]', 'stages:',
    '  test:', '    - test "$(cat marker.txt)" = committed', '    - mkdir -p "$OUT/reports" && echo "$GREETING $COMMIT" > "$OUT/reports/eval.xml"', '    - echo "$GREETING $COMMIT" > "$OUT/said.txt"',
    '  broken: [echo before, exit 3, echo never]', '  heavy: [echo heavy]', ''].join('\n'))
  writeFileSync(join(root, 'marker.txt'), 'committed\n')
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'init')
  const commit = git('rev-parse', '--short', 'HEAD')
  writeFileSync(join(root, 'marker.txt'), 'dirty\n')
  // PATH 里没有 instabox：真去找机器就会报错。
  const run = (...stages) => spawnSync(process.execPath, [CLI, 'run', ...stages], { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home, BOXCI_HOME: join(home, 'cache') } })

  const ok = run('test')
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /在本机跑 demo/)
  assert.match(ok.stdout, /在本机：全部通过/)
  const result = JSON.parse(readFileSync(join(home, 'cache', 'demo', commit, 'result.json'), 'utf8'))
  assert.equal(result.box, 'local')
  assert.equal(result.ok, true)
  assert.equal(readFileSync(join(home, 'cache', 'demo', commit, 'said.txt'), 'utf8'), `hi ${commit}\n`, '跑的是已提交的代码，产物拿回来了')
  assert.equal(readFileSync(join(home, 'cache', 'demo', commit, 'reports', 'eval.xml'), 'utf8'), `hi ${commit}\n`, '子目录产物也要从本机执行目录复制回来')
  assert.deepEqual(result.artifacts.map(item => item.name), ['reports/eval.xml', 'said.txt'])

  const failed = run('broken')
  assert.equal(failed.status, 1)
  assert.match(failed.stdout, /broken 2: 失败（退出码 3）/)
  assert.match(failed.stdout, /broken 3: 没跑到/)
  assert.ok(existsSync(join(home, 'cache', 'demo', commit, 'run.log')))

  const remote = run('test', 'heavy')
  assert.equal(remote.status, 75, '有没声明 local 的阶段就整轮上机器（这里没有 instabox，所以报机器不可用）')
})

test('在 worktree 里跑：项目名按主仓库的目录认，不按 worktree 的目录名另算一个项目', async () => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync, realpathSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { basename, join } = await import('node:path')
  const CLI = new URL('../../bin/boxci.mjs', import.meta.url).pathname
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'boxci-main-')))
  const home = mkdtempSync(join(tmpdir(), 'boxci-home-'))
  const git = (cwd, ...args) => { const out = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }); assert.equal(out.status, 0, out.stderr) }
  mkdirSync(join(root, '.bruma'))
  writeFileSync(join(root, '.bruma', 'project.yml'), 'description: 没写 name\nlocal: [test]\nstages:\n  test: [echo ok]\n')
  git(root, 'init', '-q'); git(root, 'add', '-f', '.bruma/project.yml'); git(root, 'commit', '-q', '-m', 'init')
  git(root, 'worktree', 'add', '-q', '-b', 'feat/x', '.worktrees/some-topic')
  const ran = spawnSync(process.execPath, [CLI, 'run', 'test'], { cwd: join(root, '.worktrees', 'some-topic'), encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home, BOXCI_HOME: join(home, 'cache') } })
  assert.equal(ran.status, 0, ran.stdout + ran.stderr)
  assert.ok(existsSync(join(home, 'cache', basename(root), 'latest.json')), '结果记在主仓库的名字下')
  assert.ok(!existsSync(join(home, 'cache', 'some-topic')))
})

// 腾地方：真的用 bash 跑生成的脚本。磁盘剩余用假的 df 算（总量减去这棵临时目录现在占的），所以删掉什么、剩余就涨多少。
const FILES = { 'ci/other/out/app.bin': 300, 'ci/other/src/node_modules/dep.js': 300, 'home/.cache/go-build/a': 600, 'home/.cache/pip/a': 300, 'home/go/pkg/mod/a': 300, 'home/.npm/a': 450 }
const PATHS = ['ci/other/out', 'ci/other', 'home/.cache/go-build', 'home/.cache/pip', 'home/go/pkg', 'home/.npm']
function roomy({ stack = 'go.mod', need, full = 0, command = 'true', files = FILES, paths = PATHS, upload = false }) {
  const base = mkdtempSync(join(tmpdir(), 'boxci-room-'))
  const root = join(base, 'ci'), home = join(base, 'home'), dir = join(root, 'me'), bin = join(base, 'bin')
  const fill = ([path, kb]) => { mkdirSync(dirname(join(base, path)), { recursive: true }); writeFileSync(join(base, path), Buffer.alloc(kb * 1024, 1)) }
  mkdirSync(join(dir, 'src'), { recursive: true }); mkdirSync(bin)
  writeFileSync(join(dir, 'src', stack), '')
  Object.entries(files).forEach(fill)
  // Go 的模块缓存是只读的。
  if (existsSync(join(home, 'go', 'pkg', 'mod'))) chmodSync(join(home, 'go', 'pkg', 'mod'), 0o555)
  const used = () => Number(spawnSync('du', ['-sk', base], { encoding: 'utf8' }).stdout.split('\t')[0])
  // 一开始只剩 100 KB。
  const total = used() + 100
  writeFileSync(join(bin, 'df'), `#!/bin/bash\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/x ${total} 0 $(( ${total} - $(du -sk '${base}' | cut -f1) )) 1% /"\n`)
  chmodSync(join(bin, 'df'), 0o755)
  const room = { root, needKb: need, fullKb: full }
  // upload：只跑上传前的那一遍（机器上还没有 run.sh）。
  const run = upload
    ? spawnSync('bash', ['-s'], { input: renderRoom({ dir, room }), encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home } })
    : (writeFileSync(join(dir, 'run.sh'), renderScript({ dir, commit: 'abc1234', version: 'v1', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, steps: [{ stage: 'test', index: 1, command }], room })),
      spawnSync('bash', [join(dir, 'run.sh')], { encoding: 'utf8' }))
  const left = paths.filter(path => existsSync(join(base, path)))
  const tsv = join(dir, 'result.tsv')
  const result = { run, left, mine: existsSync(join(dir, 'src', stack)), results: existsSync(tsv) ? parseResult(readFileSync(tsv, 'utf8')) : [] }
  spawnSync('chmod', ['-R', 'u+w', base]); rmSync(base, { recursive: true, force: true })
  return result
}

test('腾地方：磁盘够就什么都不清；不够时按顺序清到够为止，这个项目用得上的缓存排最后，自己的目录不碰', () => {
  const all = ['ci/other/out', 'ci/other', 'home/.cache/go-build', 'home/.cache/pip', 'home/go/pkg', 'home/.npm']
  const enough = roomy({ need: 50 })
  assert.equal(enough.run.status, 0, enough.run.stderr)
  assert.deepEqual(enough.left, all)
  assert.doesNotMatch(enough.run.stdout, /清掉/)

  // 差 250 KB：别的项目的产物（300 KB）清掉就够了。
  const first = roomy({ need: 350 })
  assert.deepEqual(first.left, all.filter(path => path !== 'ci/other/out'))
  assert.match(first.run.stdout, /::boxci:: note 磁盘只剩 0 MB，清掉 .*ci\/other\/out/)

  // 再不够：清这个项目（Go）用不上的缓存，先清大的（npm 450 KB），够了就停；Go 的缓存、别的项目的源码都还在。
  assert.deepEqual(roomy({ need: 800 }).left, ['ci/other', 'home/.cache/go-build', 'home/.cache/pip', 'home/go/pkg'])
  assert.deepEqual(roomy({ need: 1100 }).left, ['ci/other', 'home/.cache/go-build', 'home/go/pkg'])
  // 还不够：别的项目整个目录（源码和装好的依赖）。
  assert.deepEqual(roomy({ need: 1400 }).left, ['home/.cache/go-build', 'home/go/pkg'])
  // 最后才轮到这个项目用得上的，也是先清大的（编译缓存 600 KB）。
  assert.deepEqual(roomy({ need: 2000 }).left, ['home/go/pkg'])
  // 怎么都不够：这个项目用得上的缓存也清（只读的模块缓存删得掉）；自己的目录还在，步骤照常跑。
  const last = roomy({ need: 10_000_000 })
  assert.deepEqual(last.left, [])
  assert.equal(last.mine, true)
  assert.deepEqual(last.results.map(item => item.code), [0])

  // 换成 Node 的项目：先清的是 Go 的缓存（最大的那个），npm 的留着。
  assert.deepEqual(roomy({ stack: 'package.json', need: 950 }).left, ['ci/other', 'home/.cache/pip', 'home/go/pkg', 'home/.npm'])
})

test('腾地方：别的项目的产物和整个目录也是同一档里先清大的，不按名字顺序', () => {
  const files = { 'ci/a/out/x': 100, 'ci/z/out/x': 500, 'ci/b/src/x': 100, 'ci/y/src/x': 500 }
  const paths = ['ci/a/out', 'ci/z/out', 'ci/b', 'ci/y']
  // 差 400 KB：只清 z 的产物（500 KB），a 的小产物留着。
  assert.deepEqual(roomy({ files, paths, need: 500 }).left, ['ci/a/out', 'ci/b', 'ci/y'])
  // 产物全清完还差：别的项目的目录也先清大的 y，b 留着。
  assert.deepEqual(roomy({ files, paths, need: 1000 }).left, ['ci/b'])
})

test('腾地方：上传源码之前单独腾一遍，不靠 run.sh', () => {
  const first = roomy({ need: 350, upload: true })
  assert.equal(first.run.status, 0, first.run.stderr)
  assert.deepEqual(first.left, PATHS.filter(path => path !== 'ci/other/out'))
  assert.equal(first.mine, true)
})

test('腾地方：一步失败时磁盘快满了，腾出地方再跑一次；磁盘没满的失败不重跑', () => {
  // 头一次失败（留个记号），第二次通过。
  const flaky = '[ -e "$SRC/../again" ] || { touch "$SRC/../again"; exit 1; }'
  const retried = roomy({ need: 350, full: 10_000_000, command: flaky })
  assert.deepEqual(retried.results.map(item => item.code), [0])
  assert.match(retried.run.stdout, /腾出地方再跑一次/)
  const plain = roomy({ need: 350, full: 0, command: flaky })
  assert.deepEqual(plain.results.map(item => item.code), [1])
  assert.equal(plain.run.status, 1)
})

test('腾地方：只有在机器上跑的脚本才带；本机跑的脚本里没有任何清理', () => {
  const local = renderScript({ dir: '/tmp/x', commit: 'a', version: 'v', steps: [{ stage: 'test', index: 1, command: 'true' }] })
  assert.doesNotMatch(local, /make_room|rm -rf "\$target"|free_kb/)
  assert.match(renderScript({ dir: '/tmp/x', commit: 'a', version: 'v', steps: [], room: { root: '/data/home/ci' } }), /make_room/)
})
