#!/usr/bin/env node
/**
 * Claude Code 和 Codex 执行 shell 命令前的本机拦截。
 * - 整仓编译和全量测试放 InstaBox（boxci），不在这台 Mac 上跑；
 * - 交付只看本机登记、项目配置和总开关，不从远端推断；
 * - Alma 看板停用了，多步任务用统筹（`alma lead spawn`）派：统筹模式开着才能开子会话，用户关了就自己做、不自己重开；统筹同时在干活的子会话最多 3 个，子会话不再往下派活（这台 Mac 同时起太多会话会拖垮 herdr）；
 * 规矩的说明在 ~/CLAUDE.md 和 boxci 技能里，这里只把能机械判断的部分变成硬约束。它防的是忘，不防故意绕：写进脚本再跑的命令看不到。
 *
 * 由 `bruma hooks install` 复制到 ~/.local/share/bruma/guard.mjs（连同 settings.mjs）再挂上，所以只用 Node 自带的模块；改了要重装。
 * 自己出任何错都放行：宁可漏拦，也不能让所有 agent 都跑不了命令。
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readExecutor, workerMode } from './settings.mjs'

/** 和 mac/executor/lanes.ts 保持相同的文档名单；已接入的项目仍由 Worker 对 PR 分流。 */
export const FREE_DOCS = ['README.md', 'README.zh-CN.md']
export const DOCS = [...FREE_DOCS, 'CLAUDE.md', 'ROADMAP.md', 'CHANGELOG.md']
export const PROJECT_FILE = '.bruma/project.yml'
// ---- 把一段 shell 拆成一条条命令 ----

/**
 * 按 `&&`、`||`、`;`、管道、`&`、换行、括号拆成一条条命令，每条是一列词；引号和反斜杠照 shell 的规矩处理。
 * heredoc 的内容是写进文件或喂给命令的文字，不是命令，跳过。重定向（`> 文件`、`2>&1`）不是命令的词，连同目标一起去掉。
 */
export function split(command) {
  const segments = [[]]
  const heredocs = []
  let word = null
  /** 下一个词是重定向的目标，丢掉。 */
  let drop = false
  const push = () => { if (word !== null) { if (drop) drop = false; else segments.at(-1).push(word); word = null } }
  const cut = () => { push(); drop = false; if (segments.at(-1).length) segments.push([]) }
  /** 从 `start` 那一行起，跳过还没结束的 heredoc，返回之后的位置。 */
  const skip = start => {
    let at = start
    for (const { tag, strip } of heredocs.splice(0)) {
      while (at < command.length) {
        const end = command.indexOf('\n', at)
        const line = command.slice(at, end < 0 ? command.length : end)
        at = end < 0 ? command.length : end + 1
        if ((strip ? line.replace(/^\t+/, '') : line) === tag) break
      }
    }
    return at
  }
  for (let i = 0; i < command.length;) {
    const c = command[i]
    if (c === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      push()
      let j = i + 2, strip = false, tag = ''
      if (command[j] === '-') { strip = true; j++ }
      while (command[j] === ' ' || command[j] === '\t') j++
      while (j < command.length && !' \t\n;&|()<>'.includes(command[j])) { if (!`'"\\`.includes(command[j])) tag += command[j]; j++ }
      if (tag) heredocs.push({ tag, strip })
      i = j
    } else if (c === '>' || c === '<') {
      // 紧挨着的文件描述符编号（2>）是重定向的一部分；>>、>&、>|、<<< 一起跳过，后面的目标（文件、1）也丢掉。
      if (word !== null && /^\d+$/.test(word)) word = null
      push()
      i++
      while (i < command.length && '<>&|'.includes(command[i])) i++
      drop = true
    } else if (c === '\\' && i + 1 < command.length) {
      if (command[i + 1] !== '\n') word = (word ?? '') + command[i + 1]
      i += 2
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1)
      const stop = end < 0 ? command.length : end
      word = (word ?? '') + command.slice(i + 1, stop)
      i = stop + 1
    } else if (c === '"') {
      let j = i + 1, text = ''
      while (j < command.length && command[j] !== '"') {
        if (command[j] === '\\' && j + 1 < command.length && '"\\$`'.includes(command[j + 1])) { text += command[j + 1]; j += 2 } else { text += command[j]; j++ }
      }
      word = (word ?? '') + text
      i = j + 1
    } else if (c === '#' && word === null) {
      const end = command.indexOf('\n', i)
      i = end < 0 ? command.length : end
    } else if (c === ' ' || c === '\t') { push(); i++ }
    else if ('\n;&|()'.includes(c)) { cut(); i = c === '\n' && heredocs.length ? skip(i + 1) : i + 1 }
    else { word = (word ?? '') + c; i++ }
  }
  push()
  return segments.filter(segment => segment.length)
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash'])

/** 去掉命令前面的环境变量和 time、nohup、sudo、env 这类外壳；`bash -c '…'` 拆开里面那段。返回展开后的一条条命令。 */
export function expand(words) {
  let rest = [...words]
  for (;;) {
    while (rest.length && ASSIGNMENT.test(rest[0])) rest.shift()
    const name = basename(rest[0] ?? '')
    if (['time', 'nohup', 'command', 'exec', 'builtin', 'caffeinate'].includes(name)) { rest.shift(); while (rest[0]?.startsWith('-')) rest.shift(); continue }
    if (name === 'sudo' || name === 'env') {
      rest.shift()
      while (rest.length && (rest[0].startsWith('-') || ASSIGNMENT.test(rest[0]))) rest.splice(0, name === 'env' && rest[0] === '-u' ? 2 : 1)
      continue
    }
    if (name === 'nice') { rest.shift(); if (rest[0] === '-n') rest.splice(0, 2); else if (rest[0]?.startsWith('-')) rest.shift(); continue }
    if (name === 'timeout' || name === 'gtimeout') { rest.shift(); while (rest[0]?.startsWith('-')) rest.shift(); rest.shift(); continue }
    break
  }
  if (!rest.length) return []
  if (SHELLS.has(basename(rest[0]))) {
    const flag = rest.findIndex(word => /^-[a-z]*c[a-z]*$/.test(word))
    if (flag > 0 && rest[flag + 1] !== undefined) return split(rest[flag + 1]).flatMap(expand)
  }
  return [rest]
}

// ---- 看一条命令是什么 ----

const positional = words => words.filter(word => !word.startsWith('-'))
const BUILD_SCRIPT = /^(test|build|e2e)([:.-]|$)/
const JS_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const MAKE_TARGETS = new Set(['all', 'build', 'test', 'tests', 'check', 'release', 'dist', 'package'])

/**
 * 一条命令属于哪类要管的事；不用管返回 null。
 * - `build`：整仓编译或全量测试。`always` 表示不管项目接没接 boxci 都算（Go、Rust 整仓、镜像构建这类），否则只在接了 boxci 的项目里算。
 * - `worktree`：git worktree add，`path` 是要建在哪。
 * - `push`：git push，带上要推到哪。
 * - `merge`：合并 PR。`repo` 是命令里点名的仓库（owner/name），没点名就看当前目录是哪个仓库。
 * - `board`：在 Alma 看板上开工（建看板、加卡片、开工、发话、挪进进行中），看板停用了。
 * - `spawn`：统筹开子会话（`alma lead spawn`），派到别的电脑的不算；`lead` 是命令里写明的统筹（`--lead`，不在统筹会话里跑时用）。
 * - `start`：开统筹模式（`alma lead start`）。
 */
export function classify(words) {
  const [command = '', ...args] = words
  const name = basename(command)
  const build = (always = false, stage) => ({ kind: 'build', always, stage, what: words.join(' ') })
  if (name === 'alma') {
    const [group, sub] = positional(args)
    const [, , first, second] = operands(args)
    if (group === 'board' && (['new', 'add', 'run', 'send'].includes(sub) || (sub === 'move' && second === 'doing'))) return { kind: 'board', what: words.join(' ') }
    if (group === 'lead' && sub === 'spawn' && !flagValue(args, '--computer')) return { kind: 'spawn', what: `alma lead spawn ${first ?? ''}`.trim(), lead: flagValue(args, '--lead') }
    if (group === 'lead' && sub === 'start') return { kind: 'start', what: 'alma lead start', lead: flagValue(args, '--lead') }
    return null
  }
  if (name === 'go') {
    const [sub, ...pkgs] = positional(args)
    if (['build', 'test', 'vet', 'install'].includes(sub) && pkgs.some(pkg => pkg === './...' || pkg === '...')) return build(true)
    if (sub === 'build' || sub === 'install') return build()
    return null
  }
  if (name === 'cargo') {
    const sub = positional(args)[0]
    return ['build', 'b', 'test', 't', 'bench', 'run', 'r', 'check', 'c', 'clippy', 'install', 'doc'].includes(sub) ? build(true) : null
  }
  if (name === 'docker' || name === 'docker-compose') {
    const subs = positional(args)
    const compose = name === 'docker-compose' || subs[0] === 'compose'
    if (compose ? subs.includes('build') || (subs.includes('up') && args.includes('--build')) : subs[0] === 'build' || (subs[0] === 'buildx' && ['build', 'bake'].includes(subs[1]))) return build(true)
    return null
  }
  if (name === 'mvn' || name === 'mvnw') return positional(args).some(goal => ['compile', 'test', 'package', 'verify', 'install', 'deploy'].includes(goal)) ? build(true) : null
  if (name === 'gradle' || name === 'gradlew') return positional(args).some(task => ['build', 'test', 'assemble', 'check', 'bootJar', 'jar'].includes(task)) ? build(true) : null
  if (name === 'make' || name === 'gmake') {
    const targets = []
    for (let i = 0; i < args.length; i++) {
      if (['-C', '-f', '-j', '-l', '-I', '-o', '-W'].includes(args[i]) && !/^-j\d/.test(args[i])) { i++; continue }
      if (!args[i].startsWith('-') && !args[i].includes('=')) targets.push(args[i])
    }
    return !targets.length || targets.some(target => MAKE_TARGETS.has(target)) ? build() : null
  }
  if (JS_RUNNERS.has(name)) {
    const subs = positional(args)
    const runner = subs.findIndex(sub => ['exec', 'x', 'dlx'].includes(sub))
    if (runner !== -1 && subs.slice(0, runner).every(sub => !BUILD_SCRIPT.test(sub) && sub !== 'run')) return classify(args.slice(args.indexOf(subs[runner]) + 1).filter(arg => !['-y', '--yes', '--'].includes(arg)))
    const run = subs.findIndex(sub => sub === 'run' || sub === 'run-script')
    const script = run !== -1 ? subs[run + 1] : subs.find(sub => ['test', 't', 'tst', 'build'].includes(sub))
    const stage = script && (['t', 'tst'].includes(script) ? 'test' : script)
    return stage && (BUILD_SCRIPT.test(stage) || ['t', 'tst'].includes(script)) ? build(false, stage) : null
  }
  if (name === 'npx' || name === 'bunx') return classify(args.filter(arg => !['-y', '--yes', '--'].includes(arg) && !arg.startsWith('--package')))
  if (name === 'vitest' || name === 'jest') {
    const rest = positional(args)
    const files = rest[0] === 'run' ? rest.slice(1) : rest
    return files.length ? null : build()
  }
  if (['vite', 'next', 'nuxt', 'astro', 'remix'].includes(name)) return positional(args)[0] === 'build' ? build() : null
  if (name === 'webpack') return build()
  if (name === 'pytest' || (/^python[\d.]*$/.test(name) && args[0] === '-m' && args[1] === 'pytest')) {
    const rest = name === 'pytest' ? args : args.slice(2)
    return positional(rest).length ? null : build()
  }
  if (name === 'git') return gitCommand(args)
  if (name === 'gh') return ghCommand(args)
  if (name === 'curl') {
    const repo = args.map(arg => /api\.github\.com\/repos\/([^/\s]+\/[^/\s]+)\/pulls\/\d+\/merge\b/.exec(arg)?.[1]).find(Boolean)
    return repo ? { kind: 'merge', repo, what: words.join(' ') } : null
  }
  return null
}

/** git 的全局选项后面才是子命令；`-C <目录>` 换了目录要记下。 */
function gitCommand(args) {
  let i = 0, dir
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '-C') { dir = args[i + 1]; i += 2 } else if (['-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i])) i += 2
    else i++
  }
  if (args[i] === 'commit') return { kind: 'commit', dir, message: messageOf(args.slice(i + 1)), what: ['git', ...args].join(' ') }
  if (args[i] === 'worktree' && args[i + 1] === 'add') {
    // git worktree add [选项] <目录> [<提交>]：第一个不是选项、也不是选项的值的词就是目录。
    const rest = args.slice(i + 2)
    let path
    for (let j = 0; j < rest.length && path === undefined; j++) {
      if (['-b', '-B', '--reason', '--orphan'].includes(rest[j])) j++
      else if (!rest[j].startsWith('-')) path = rest[j]
    }
    return path === undefined ? null : { kind: 'worktree', dir, path, what: ['git', ...args].join(' ') }
  }
  if (args[i] !== 'push') return null
  const rest = args.slice(i + 1)
  const flags = new Set(), targets = []
  for (let j = 0; j < rest.length; j++) {
    const arg = rest[j]
    if (['-o', '--push-option', '--repo', '--receive-pack', '--exec'].includes(arg)) { j++; continue }
    if (arg.startsWith('-')) flags.add(arg.split('=')[0])
    else targets.push(arg)
  }
  const [, ...refspecs] = targets
  return { kind: 'push', dir, refspecs, all: flags.has('--all') || flags.has('--mirror'), dry: flags.has('-n') || flags.has('--dry-run'),
    remove: flags.has('-d') || flags.has('--delete'), tags: flags.has('--tags'),
    what: ['git', ...args].join(' ') }
}

/** git commit 里带值的选项（值另起一个词时要跳过）。 */
const COMMIT_VALUES = new Set(['-m', '-F', '-C', '-c', '-t', '--message', '--file', '--reuse-message', '--reedit-message', '--template',
  '--author', '--date', '--fixup', '--squash', '--trailer', '--cleanup'])

/** git commit 用 -m 给的提交信息（有几个 -m 取第一个，就是标题那段）；用文件、编辑器、沿用旧信息的返回 undefined。 */
function messageOf(args) {
  for (let j = 0; j < args.length; j++) {
    const arg = args[j]
    if (arg === '--') break
    if (arg === '-m' || arg === '--message') return args[j + 1]
    if (arg.startsWith('--message=')) return arg.slice('--message='.length)
    if (arg.startsWith('--')) { if (COMMIT_VALUES.has(arg)) j++; continue }
    if (arg.startsWith('-') && arg.length > 1) {
      // 连写的短选项：-qam msg、-mmsg；别的带值的（-F 文件）值是剩下的字或下一个词。
      for (let k = 1; k < arg.length; k++) {
        if (arg[k] === 'm') return k === arg.length - 1 ? args[j + 1] : arg.slice(k + 1)
        if (COMMIT_VALUES.has(`-${arg[k]}`)) { if (k === arg.length - 1) j++; break }
      }
    }
  }
}

/** 提交信息的标题（第一行）。`-m "$(cat <<'EOF' … EOF)"` 取 heredoc 的第一行；别的要 shell 展开才知道的（变量、命令替换）返回 undefined。 */
function titleOf(message) {
  if (message === undefined) return undefined
  const heredoc = /^\$\(cat\s*<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n\s*\2\s*\)\s*$/.exec(message)
  const text = heredoc ? heredoc[3] : message
  if (!heredoc && /\$|`/.test(text)) return undefined
  return text.trim().split('\n')[0]?.trim() || undefined
}

/** 提交、PR 标题的写法：英文的 Conventional Commits（12-06 定：仓库要能公开）。 */
const TITLE = /^(feat|fix|perf|refactor|docs|test|build|ci|chore|revert|style)(\([\w./-]+\))?!?: \S/
const CJK = /[\u2E80-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/
export const TITLE_HINT = '提交和 PR 标题一律英文，写成 Conventional Commits：`feat: …`、`fix(scope): …`（还有 perf、refactor、docs、test、build、ci、chore、revert），后面是给用户看的一句话'
/**
 * 标题哪里不合规矩：合规返回 null。
 * 只拦中文、不判断是不是英文（12-07 定）：这些仓库里 agent 只写中文或英文；判断语种要语言识别，只许 ASCII 也挡不住纯 ASCII 的外文，还误伤 —、→。
 */
export function titleProblem(title) {
  if (CJK.test(title)) return '用了中文'
  if (!TITLE.test(title)) return '不是 Conventional Commits 的写法'
  return null
}

function ghCommand(args) {
  const what = ['gh', ...args].join(' ')
  if (args[0] === 'pr' && args[1] === 'merge') {
    // 仓库可以用 -R/--repo 点名，也可以直接给 PR 的链接。
    const flag = args.findIndex(arg => arg === '-R' || arg === '--repo')
    const named = flag !== -1 ? args[flag + 1] : args.find(arg => arg.startsWith('--repo='))?.slice('--repo='.length)
    const linked = args.map(arg => /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/\d+/.exec(arg)?.[1]).find(Boolean)
    const repo = (named ?? linked)?.replace(/^(https:\/\/)?github\.com\//, '').replace(/\.git$/, '')
    return { kind: 'merge', ...(repo ? { repo } : {}), what }
  }
  if (args[0] === 'api') {
    const repo = args.map(arg => /(?:^|\/)repos\/([^/\s]+\/[^/\s]+)\/pulls\/\d+\/merge\b/.exec(arg)?.[1]).find(Boolean)
    if (repo) return { kind: 'merge', repo, what }
    // GraphQL 的合并只给 PR 的内部编号，看不出是哪个仓库：按当前目录判断。
    if (args.some(arg => /mergePullRequest|enablePullRequestAutoMerge/.test(arg))) return { kind: 'merge', what }
  }
  return null
}

// ---- 判断 ----

/**
 * 一段命令放不放行：放行返回 null，否则返回给 agent 看的原因。
 * `look` 按目录查本机登记；命令显式指定了不同仓库时按仓库名查。
 */
export function verdict(command, cwd, look, byRepo = () => false, team = undefined) {
  let dir = cwd
  /** 这段命令里前面已经开了几个子会话：它们这会儿还没登记，也算在干活；前面开了统筹模式，后面的子会话就算在统筹模式里开的。 */
  let spawned = 0, started = false
  for (const words of Array.isArray(command) ? expand(command) : split(command).flatMap(expand)) {
    if (basename(words[0]) === 'cd') { dir = goTo(dir, words[1]); continue }
    if (basename(words[0]) === 'pushd' && words[1]) { dir = goTo(dir, words[1]); continue }
    const at = basename(words[0]) === 'node' ? words.findIndex(word => basename(word) === 'bruma.mjs') : 0
    if (at >= 0 && /^bruma(?:\.mjs)?$/.test(basename(words[at]))) {
      const args = words.slice(at + 1).filter(arg => arg !== '--json' && arg !== '--')
      if (args.find((arg, i) => !arg.startsWith('-') && args[i - 1] !== '--commit') === 'backfill') {
        return 'bruma 拦下了：Coding Agent 不能代用户确认补发 CD。请用户在 Bruma.app 点击「确认补发」或亲自在终端操作。'
      }
      if (args[0] === 'project' && (args[1] === 'confirm' || args[1] === 'migrate' || (args[1] === 'register' && !args.includes('--draft')))) {
        return 'bruma 拦下了：Coding Agent 不能自行确认启用配置。请用户在 Bruma.app 点击「确认启用」或亲自在终端运行 bruma project confirm。起草请用 project register --draft。'
      }
    }
    const found = classify(words)
    if (!found) continue
    if (found.kind === 'spawn') Object.assign(found, { before: spawned++, started })
    const cwdForCommand = found.dir ? goTo(dir, found.dir) : dir
    const reason = judge(found, cwdForCommand, look, byRepo, team)
    if (reason) return reason
    if (found.kind === 'start') started = true
  }
  return null
}

/** 一个统筹同时在干活的子会话最多几个。 */
export const MAX_THREADS = 3
/** 刚开的子会话 agent 还没起来、herdr 里看不出在干活：开出来这么久之内都算在干活。 */
const STARTING_MS = 2 * 60_000

/** alma 命令里带值的选项：跳过它们的值，剩下的才是子命令和参数。 */
const ALMA_VALUE_FLAGS = new Set(['--body', '--pane', '--index', '--workspace', '--cwd', '--agent', '--model', '--computer', '--title', '--parallel', '--name', '--file', '--lead', '--goal',
  '--follow', '--project', '--nudge-after', '--max-nudges', '--lines', '--wait', '--option', '--text', '--timeout', '--if'])
function operands(args) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.startsWith('-') && arg.length > 1) { if (!arg.includes('=') && ALMA_VALUE_FLAGS.has(arg)) i++; continue }
    out.push(arg)
  }
  return out
}
const flagValue = (args, name) => {
  const at = args.findIndex(arg => arg === name || arg.startsWith(`${name}=`))
  return at === -1 ? undefined : args[at].includes('=') ? args[at].slice(name.length + 1) : args[at + 1]
}

function goTo(dir, target) {
  if (!target) return homedir()
  if (target === '-') return dir
  if (target === '~' || target.startsWith('~/')) return join(homedir(), target.slice(1))
  return resolve(dir, target)
}

function judge(found, dir, look, byRepo, team) {
  if (found.kind === 'board') {
    return `bruma 拦下了：\`${found.what}\`。Alma 看板停用了，多步任务用统筹派：先 \`alma lead start --goal "<目标>"\` 开统筹模式（开了以后只派不做），`
      + `再 \`alma lead spawn "<标题>" --file - <<'EOF'\` 开子会话（任务写全：目标、文件和约束、做到哪停、怎么验证），同时在干活的最多 ${MAX_THREADS} 个；`
      + '做完的 `alma lead archive #n`。统筹模式被用户关了的会话自己做，不重开。'
  }
  if (found.kind === 'start') {
    const self = found.lead ?? team?.self
    if (!team || !self || team.registry().leads.get(self) !== false) return null
    return `bruma 拦下了：\`${found.what}\`。这个会话的统筹模式是关着的：关了就是要你自己做，你不自己重开。`
      + '真要拆给别的会话做，把怎么拆写清楚停下来问用户，由他从标签页菜单打开统筹模式。'
  }
  if (found.kind === 'spawn') {
    const self = found.lead ?? team?.self
    if (!team || !self) return null
    const { leads, threads } = team.registry()
    const parent = threads.find(thread => thread.ref === self && !thread.archived)
    if (parent) {
      return `bruma 拦下了：\`${found.what}\`。你是统筹（${parent.lead}）开的子会话，不再往下派活：只派一层，免得会话越开越多拖垮这台 Mac。`
        + '活太大就把怎么拆、先做哪块写清楚，停下这一轮汇报，由统筹去拆。'
    }
    if (!found.started && leads.get(self) === false) {
      return `bruma 拦下了：\`${found.what}\`。这个会话的统筹模式关着：这件活自己做，不再开新的子会话，也不自己 \`alma lead start\` 重开。`
        + '已有的子会话照常 `alma lead send`、`wait`、`archive`（转用户的决定、等它做完、标做完）。真要拆给别的会话做，停下来问用户，由他从标签页菜单打开统筹模式。'
    }
    if (!found.started && !leads.has(self)) {
      return `bruma 拦下了：\`${found.what}\`。这个会话还没开统筹模式：一个会话做得完的就自己做；确实要拆成几块并行，`
        + '先 `alma lead start --goal "<目标>"` 开统筹模式（开了以后你只派不做，活都交给子会话），再开子会话。'
    }
    const mine = threads.filter(thread => thread.lead === self && !thread.archived)
    if (mine.length + found.before < MAX_THREADS) return null
    const busy = team.busy()
    const now = Date.now()
    const running = mine.filter(thread => busy.has(terminalOf(thread.ref)) || now - thread.created < STARTING_MS).length + found.before
    if (running < MAX_THREADS) return null
    return `bruma 拦下了：\`${found.what}\`。一个统筹同时在干活的子会话最多 ${MAX_THREADS} 个（现在 ${running} 个：这台 Mac 同时起太多会话会拖垮 herdr）。`
      + '等一个停下再开（`alma lead wait --any`）；任务按能独立上线的大块切，子会话少而长。'
  }
  const project = look(dir)
  if (['build', 'commit', 'worktree'].includes(found.kind) && !project?.registered) return null
  if (found.kind === 'build') {
    if (project.stages) {
      // Go、Rust 整仓和镜像构建独立于项目设置，不能仅靠 local 豁免。
      const box = project.box
      if (!box || box === 'worker' || box === 'local') {
        if (!found.always) return null
        return `bruma 拦下了：\`${found.what}\` 需要在 InstaBox 上跑。项目默认本机，请运行 \`boxci run <阶段> --box <机器名>\`。`
      }
      if (!found.always && (project.local?.includes(found.stage) || !found.stage && project.local?.length)) return null
      return `bruma 拦下了：\`${found.what}\` 是整仓编译或全量测试，这台 Mac 跑不动，按规矩放到 InstaBox 上跑：在 ${project.root} 运行 \`boxci run <阶段>\``
        + `（这个项目的阶段：${project.stages.join('、') || '见 .bruma/project.yml 的 stages'}）。只测改动的那个包或文件可以在本机跑。`
    }
    if (!found.always) return null
    return `bruma 拦下了：\`${found.what}\` 是整仓编译或全量测试，这台 Mac 跑不动，按规矩放到 InstaBox 上跑。这个项目还没接入 boxci：先照 boxci 技能在 .bruma/project.yml 写好 ci.stages 和 ci.box，再 \`boxci run <阶段>\`。只测改动的那个包可以在本机跑。`
  }
  if (found.kind === 'commit') {
    const title = titleOf(found.message)
    const problem = title === undefined ? null : titleProblem(title)
    if (!problem) return null
    return `bruma 拦下了：提交标题“${title}”${problem}。${TITLE_HINT}；正文也用英文。比如 \`feat: show usage by project\`、\`fix(sync): keep the cursor after a restart\`。`
  }
  if (found.kind === 'worktree') {
    // ~/Project 下只放项目本身：worktree 建在仓库里面的 .worktrees/（桌面版自己建的 .claude/worktrees/ 也行）。
    // 建在仓库旁边的话 boxci 把它当成另一个项目、Claude 要重新问信不信任、合并后也没人清。别处（临时目录、执行方的工作目录）不管。
    const target = found.path === '~' || found.path.startsWith('~/') ? join(homedir(), found.path.slice(1)) : resolve(dir, found.path)
    const home = project.main()
    // 只管建到“放项目的那个目录”里的（仓库旁边、仓库里别的位置）。
    if (!target.startsWith(dirname(home) + '/')) return null
    if ([join(home, '.worktrees'), join(home, '.claude', 'worktrees')].some(inside => target.startsWith(inside + '/'))) return null
    return `bruma 拦下了：\`${found.what}\`。worktree 建在仓库里面的 .worktrees/ 下，不建在仓库旁边（~/Project 下只放项目本身）：`
      + `在 ${home} 里运行 \`git worktree add .worktrees/${basename(target)} ...\`。做完、PR 合并后用 \`git worktree remove\` 清掉。`
  }
  if (found.kind === 'merge') {
    const target = found.repo ?? project?.origin()
    const hint = look.configHint?.(target)
    if (hint) return `bruma 拦下了：合并前${hint}`
    const named = found.repo && found.repo.toLowerCase() !== project?.origin()?.toLowerCase()
    if (!(named ? byRepo(found.repo) : project?.delivery())) return null
    return `bruma 拦下了：\`${found.what}\`。这个项目已启用 Bruma CI/CD，请不要自行合并。${target ? `如尚未创建 PR，请先推送分支并创建 PR；已有 PR 可运行 \`bruma ship ${target}#<PR编号>\` 立即交给本机 Worker，也可以等待 Worker 定时扫描。` : '请先配置 GitHub origin 并创建 PR，再交给本机 Worker。'}`
  }
  if (found.kind === 'push') {
    if (!project || found.dry) return null
    const branch = project.branch()
    const guarded = new Set(['main', 'master', project.base()].filter(Boolean))
    const spec = found.refspecs.find(item => guarded.has(target(item, branch, found.remove)))
    const hit = found.all ? 'main'
      : found.refspecs.length ? (spec ? target(spec, branch, found.remove) : undefined)
      : found.tags ? undefined : (guarded.has(branch) ? branch : undefined)
    if (!hit) return null
    const hint = look.configHint?.(project.origin())
    if (hint) return `bruma 拦下了：不能直推 ${hit}。${hint}`
    if (!project.delivery()) return null
    const origin = project.origin()
    return `bruma 拦下了：\`${found.what}\`。接入 Bruma CI/CD 的项目不能直推 ${hit}；请先在功能分支提交、推送并创建或复用 PR，再运行 \`bruma ship ${origin ? `${origin}#<PR编号>` : '<owner/repo#PR>'}\` 交给本机 Worker（或等待 Worker 定时扫描），由 Worker 按项目规则决定免评估直通还是完整评估并合并。`
  }
  return null
}

/** 一个 refspec 推到对方的哪个分支。 */
function target(spec, branch, remove) {
  const plain = spec.replace(/^\+/, '')
  const to = remove ? plain : plain.includes(':') ? plain.slice(plain.indexOf(':') + 1) : plain === 'HEAD' || plain === '@' ? branch : plain
  return to?.replace(/^refs\/heads\//, '')
}

// ---- 读项目的情况 ----

const GIT = existsSync('/usr/bin/git') ? '/usr/bin/git' : 'git'
const git = (root, args) => {
  try { return execFileSync(GIT, ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim() } catch { return null }
}

/** worktree 的 .git 是一个文件，写着 `gitdir: <主仓库>/.git/worktrees/<名字>`：据此找到主仓库的目录；不是 worktree 就返回原目录。 */
export function mainOf(root) {
  try {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(root, '.git'), 'utf8'))?.[1]
    const at = pointer && /^(.*)\/\.git\/worktrees\/[^/]+$/.exec(resolve(root, pointer))
    return at ? at[1] : root
  } catch { return root }
}

/** 取 YAML 映射中一个键的内容，并移除它的缩进层级。 */
function yamlSection(text, key) {
  const lines = text.split('\n')
  const at = lines.findIndex(line => new RegExp(`^["']?${key}["']?:`).test(line))
  if (at === -1) return undefined
  const tail = lines[at].slice(key.length + 1).trim()
  if (tail.startsWith('{')) return tail
  const body = []
  for (const line of lines.slice(at + 1)) {
    if (line.trim() && !line.trimStart().startsWith('#') && !/^\s/.test(line)) break
    body.push(line)
  }
  const indent = Math.min(...body.filter(line => line.trim() && !line.trimStart().startsWith('#')).map(line => /^\s*/.exec(line)[0].length), Infinity)
  return Number.isFinite(indent) ? body.map(line => line.slice(indent)).join('\n') : ''
}

/** 读取简单 YAML 列表值，支持行内列表和缩进列表。 */
function yamlList(text, key) {
  const lines = text.split('\n')
  const at = lines.findIndex(line => new RegExp(`^["']?${key}["']?:`).test(line))
  if (at === -1) return []
  const match = /^(\s*)[\w.-]+:\s*(.*?)(?:\s+#.*)?$/.exec(lines[at])
  if (!match) return []
  const indent = match[1].length
  const value = match[2]
  const clean = item => item.trim().replace(/^['"]|['"]$/g, '')
  const inline = /^\[(.*)\]$/.exec(value)
  if (inline) return inline[1].split(',').map(clean).filter(Boolean)
  if (value) return /^[\w.-]+$/.test(value) ? [value] : []
  const names = []
  for (const line of lines.slice(at + 1)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const item = /^(\s*)-\s*(.+?)(?:\s+#.*)?$/.exec(line)
    if (!item || item[1].length <= indent) break
    names.push(clean(item[2]))
  }
  return names
}

// 无独立 Worker 登记信息时，从当前层的简单 YAML 或行内映射读机器名。
function boxOf(section) {
  if (!section.startsWith('{')) return /^["']?box["']?:[ \t]*["']?([\w.-]+)/m.exec(section)?.[1]
  const body = section.slice(1, section.lastIndexOf('}'))
  let depth = 0, quote = '', start = 0
  const entries = []
  for (let i = 0; i <= body.length; i++) {
    const char = body[i]
    if (quote) { if (char === quote && body[i - 1] !== '\\') quote = ''; continue }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '{') depth++
    else if (char === '}') depth--
    else if ((char === ',' && depth === 0) || i === body.length) {
      entries.push(body.slice(start, i))
      start = i + 1
    }
  }
  const entry = entries.find(value => /^\s*["']?box["']?\s*:/.test(value))
  return entry && /^\s*["']?box["']?\s*:\s*["']?([\w.-]+)/.exec(entry)?.[1]
}

/** project.yml 里声明在本机跑的轻阶段，支持顶层和 ci 下的 local。 */
export function localOf(text) {
  const flow = /(?:^|[, {])local:\s*\[([^\]]*)\]/.exec(text)
  if (flow) return flow[1].split(',').map(item => item.trim().replace(/^['"]|['"]$/g, '')).filter(item => /^[\w.-]+$/.test(item))
  const ci = yamlSection(text, 'ci')
  const local = yamlList(ci ?? text, 'local')
  return local.filter(item => /^[\w.-]+$/.test(item))
}

/** 读取 stages 下的阶段名，支持任意一致缩进和行内映射。 */
export function stagesOf(text) {
  const flow = /(?:^|[, {])stages:\s*\{([^}]*)\}/.exec(text)
  if (flow) return [...flow[1].matchAll(/(?:^|,)\s*([\w.-]+):/g)].map(match => match[1])
  const lines = text.split('\n')
  const at = lines.findIndex(line => /^\s*stages:/.test(line))
  if (at === -1) return []
  const parentIndent = /^\s*/.exec(lines[at])[0].length
  const tail = lines[at].slice(lines[at].indexOf('stages:') + 7).trim()
  const inline = /^\{(.*)\}$/.exec(tail)
  if (inline) return [...inline[1].matchAll(/(?:^|,)\s*([\w.-]+):/g)].map(match => match[1])
  const names = []
  let childIndent
  for (const line of lines.slice(at + 1)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const indent = /^\s*/.exec(line)[0].length
    if (indent <= parentIndent) break
    const key = /^\s*([\w.-]+):/.exec(line)
    if (!key) continue
    if (childIndent === undefined) childIndent = indent
    if (indent === childIndent) names.push(key[1])
  }
  return names
}

// 每次 hook 调用按需取一次；不要用旧心跳判断开关、登记或 CI 能力。
export function localLook(settings, read = () => JSON.parse(execFileSync(process.execPath, [join(settings.repo, 'mac/cli/guard-state.mjs')],
  { encoding: 'utf8', timeout: 7000, stdio: ['ignore', 'pipe', 'ignore'] }))) {
  let rows
  function projects() {
    if (!rows) { try { rows = read() } catch { rows = [] } }
    return rows
  }
  const look = dir => lookAt(dir, projects)
  const byRepo = repo => repo && projects().find(project => project.repo?.toLowerCase() === repo.toLowerCase())
  look.configHint = repo => byRepo(repo)?.hint
  return { look, remote: repo => !!byRepo(repo)?.delivery }
}

/** 真的去看一个目录所在的项目：往上找 .git；git 只在要判断推送或合并时才调。 */
export function lookAt(dir, projects) {
  let root = dir
  while (!existsSync(join(root, '.git'))) {
    const up = dirname(root)
    if (up === root) return null
    root = up
  }
  const main = realpathSync(mainOf(root))
  const row = () => projects?.().find(p => p.path === main)
  const file = join(main, PROJECT_FILE)
  const source = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const ci = yamlSection(source, 'ci')
  const declared = stagesOf(ci ?? source)
  const boxci = declared.length ? declared : null
  let base
  const project = {
    root,
    main: () => main,
    get registered() { return !!row() },
    get stages() { const stages = row()?.stages; return stages?.length ? stages : boxci },
    get box() { return row()?.stages?.length ? row().box : boxOf(ci ?? source) },
    /** 声明在本机跑的轻阶段。 */
    get local() { return row()?.stages?.length ? row().local : boxci?.length ? localOf(ci ?? source).filter(stage => boxci.includes(stage)) : [] },
    base: () => base ??= (git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']) ?? '').replace(/^origin\//, ''),
    // 分离 HEAD 时没有分支名，返回 null；刚 init 还没提交的也认得出分支名。
    branch: () => git(root, ['symbolic-ref', '--short', 'HEAD']),
    /** origin 指向的 GitHub 仓库（owner/name）。 */
    origin: () => /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(git(root, ['remote', 'get-url', 'origin']) ?? '')?.[1],
    delivery: () => !!row()?.delivery,
  }
  return project
}

/** hook 的 PATH 里未必有 hc，所以先找家目录下装的那个。 */
const HC = () => existsSync(join(homedir(), '.local', 'bin', 'hc')) ? join(homedir(), '.local', 'bin', 'hc') : 'hc'

/** 本机 herdr 里在干活、停在选择题上的终端（`t7p`）；查不到当没有。 */
export function busyTerminals(hc = HC()) {
  try {
    const { terminals } = JSON.parse(execFileSync(hc, ['ls', '--json'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }))
    return new Set((terminals ?? []).filter(item => item?.status === 'working' || item?.status === 'blocked').map(item => item.address))
  } catch { return new Set() }
}

/** Alma 统筹（`alma lead`）的登记：哪个会话开了统筹、派出了哪些子会话。没有文档，读 Alma 0.4.1782 的代码看出来的。 */
export const LEADS = join(homedir(), 'Library', 'Application Support', 'alma', 'leads', 'leads.json')
const LOCAL = /^herdr:hc:[\w-]+$/
/** 本机 herdr 会话在 Alma 里的写法对应的终端：`herdr:hc:t7p` → `t7p`；别的返回 undefined。 */
export const terminalOf = ref => LOCAL.test(ref ?? '') ? ref.slice('herdr:hc:'.length) : undefined

/**
 * 统筹的登记：`{ leads, threads }`。`leads` 是当过统筹的会话（本机 herdr 会话 `herdr:hc:t7n`，或 Alma 对话 `alma:<编号>`）→ 统筹模式开着没有；
 * 关了统筹模式登记还在，没开统筹模式就 `alma lead spawn` 过的也登记成关着。
 * `threads` 是派到这台 Mac 的 herdr 里的子会话：`[{ ref, lead, archived, created }]`，`ref` 是子会话（`herdr:hc:t7p`），`lead` 是开它的统筹，
 * `archived` 是统筹把它标成了做完（`alma lead archive`），`created` 是开出来的时间（毫秒）；派到别的电脑、Alma 对话当的子会话不算。
 * Alma 升级换了格式就读不懂，当没有：执行方的 Alma 升级检查会报出来。
 */
export function leadRegistry(file = LEADS) {
  const leads = new Map(), threads = []
  try {
    const store = JSON.parse(readFileSync(file, 'utf8'))
    if (store?.version !== 2 || !store.leads || typeof store.leads !== 'object') return { leads, threads }
    for (const lead of Object.values(store.leads)) {
      if (typeof lead?.ref !== 'string' || !Array.isArray(lead.children)) continue
      leads.set(lead.ref, lead.active === true)
      threads.push(...lead.children.filter(child => typeof child?.ref === 'string' && LOCAL.test(child.ref) && !child.computer)
        .map(child => ({ ref: child.ref, lead: lead.ref, archived: child.archived === true, created: typeof child.createdAt === 'number' ? child.createdAt : 0 })))
    }
  } catch { return { leads: new Map(), threads: [] } }
  return { leads, threads }
}
/** 统筹派到这台 Mac 的 herdr 里的子会话（`leadRegistry` 的 `threads`）。 */
export const leadThreads = (file = LEADS) => leadRegistry(file).threads

/**
 * 拦统筹派活要看的：`self` 是跑这条命令的会话，用 Alma 的写法（herdr 里的 `herdr:hc:t7n`、Alma 对话 `alma:<编号>`）；
 * `registry` 读统筹的登记，`busy` 查本机 herdr 里在干活的终端。用到时才读。
 */
export const teamOf = (self, registry = () => leadRegistry(), busy = () => busyTerminals()) => ({ self, registry, busy })

// ---- 作为 hook 运行 ----

export function respond(input, look = lookAt, log = () => {}, byRepo = undefined, team = teamOf) {
  if (input?.tool_name !== 'Bash') return { code: 0 }
  const command = input.tool_input?.command
  if (typeof command !== 'string' && !Array.isArray(command)) return { code: 0 }
  const cwd = typeof input.cwd === 'string' ? input.cwd : homedir()
  const self = process.env.HC_TERMINAL_ID ? `herdr:hc:${process.env.HC_TERMINAL_ID}` : undefined
  const reason = verdict(command, cwd, look, byRepo, team(self))
  if (!reason) return { code: 0 }
  log({ agent: input.hook_event_name ? (input.turn_id ? 'codex' : 'claude') : 'unknown', cwd, command, reason })
  return { code: 2, stderr: reason }
}

const LOG = join(homedir(), '.local', 'share', 'bruma', 'guard.log')

async function main() {
  // 你启动 agent 时设了这个就整体放行；agent 在命令前面加同名变量没用，hook 读的是 agent 进程自己的环境。
  if (process.env.BRUMA_GUARD === 'off') return 0
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const log = entry => {
    try { mkdirSync(dirname(LOG), { recursive: true }); appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`) } catch {}
  }
  const input = JSON.parse(text)
  const settings = readExecutor()
  const local = workerMode(settings) === 'standalone' ? localLook(settings) : undefined
  const { code, stderr } = respond(input, local?.look, log, local?.remote)
  if (stderr) process.stderr.write(`${stderr}\n`)
  return code
}

// 被直接运行时才当 hook 跑（测试里是被导入）。比真实路径：macOS 的临时目录、家目录下的软链会让同一个文件有两种写法。
const direct = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (process.argv[1] && direct()) {
  main().then(code => { process.exitCode = code }, () => { process.exitCode = 0 })
}
