#!/usr/bin/env node
/**
 * 执行点拦截：Claude Code、Codex、Alma 每次要跑 shell 命令之前，先问这里该不该放行。
 * - 整仓编译和全量测试放 InstaBox（boxci），不在这台 Mac 上跑；
 * - 接入交付的仓库，agent 不自己合并 PR、不直接推 main（只改 CLAUDE.md、README.md、ROADMAP.md 的可以直推）；只改文档的分支不单独开 PR；
 * - 中台派的 herdr 会话由中台跟，Alma 不再跟一遍（`alma herdr follow`）；
 * - Alma 看板停用了，多步任务用统筹（`alma lead spawn`）派：统筹模式开着才能开子会话，用户关了就自己做、不自己重开；统筹同时在干活的子会话最多 3 个，子会话不再往下派活（这台 Mac 同时起太多会话会拖垮 herdr）；
 * - 中台派的工单没人在场，不连线上的机器（`ssh`、`scp`、`sftp`、`rsync` 到设置里 `production` 列的主机）。
 * 规矩的说明在 ~/CLAUDE.md 和 boxci 技能里，这里只把能机械判断的部分变成硬约束。它防的是忘，不防故意绕：写进脚本再跑的命令看不到。
 *
 * 由 `bruma hooks install` 复制到 ~/.local/share/bruma/guard.mjs（连同 settings.mjs）再挂上，所以只用 Node 自带的模块；改了要重装。
 * 自己出任何错都放行：宁可漏拦，也不能让所有 agent 都跑不了命令。
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { excluded, localSettings, ownedBy, readExecutor, workerMode } from './settings.mjs'

/** 不走 PR、可以直接推 main 的文档。和 mac/executor/lanes.ts 的 FREE_DOCS 是同一份名单，改要一起改。 */
export const FREE_DOCS = ['README.md', 'README.zh-CN.md']
/**
 * 只改这些的分支不单独开 PR，跑 bruma ship 直接合入。CLAUDE.md、ROADMAP.md 只留本机、不进 git，
 * 还没迁移的仓库里的、迁移时删掉它们的提交照文档算；CHANGELOG.md 只有把它当产品内容的项目留着。
 */
export const DOCS = [...FREE_DOCS, 'CLAUDE.md', 'ROADMAP.md', 'CHANGELOG.md']
export const PROJECT_FILE = '.bruma/project.yml'
/** 旧写法：只有交付配置。默认分支上没有 project.yml 时还认它。 */
export const LEGACY_DELIVERY_FILE = '.bruma/delivery.yml'
/** 找交付配置的顺序。 */
export const DELIVERY_FILES = [PROJECT_FILE, LEGACY_DELIVERY_FILE]

/** project.yml 顶层是否明确开启交付：只认非空的顶层 delivery 映射，不解析嵌套项或注释。 */
function deliveryEnabled(text) {
  const lines = text.split('\n')
  const at = lines.findIndex(line => /^delivery\s*:\s*(?:#.*)?$/.test(line) || /^delivery\s*:\s*\{.*\}\s*(?:#.*)?$/.test(line))
  if (at === -1) return false
  const inline = /^delivery\s*:\s*\{(.*)\}\s*(?:#.*)?$/.exec(lines[at])
  if (inline) return inline[1].trim().length > 0
  for (const line of lines.slice(at + 1)) {
    if (/^\S/.test(line) && line.trim() && !line.trimStart().startsWith('#')) break
    if (/^ {2}\S/.test(line) && !line.trimStart().startsWith('#')) return true
  }
  return false
}
/** 中台派的工单的分支：bruma/<工单前8位>。 */
const TICKET_BRANCH = /^bruma\/[0-9a-f]{8}$/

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
 * - `follow`：让 Alma 跟进一个 herdr 会话，`pane` 是哪个会话。
 * - `board`：在 Alma 看板上开工（建看板、加卡片、开工、发话、挪进进行中），看板停用了。
 * - `spawn`：统筹开子会话（`alma lead spawn`），派到别的电脑的不算；`lead` 是命令里写明的统筹（`--lead`，不在统筹会话里跑时用）。
 * - `start`：开统筹模式（`alma lead start`）。
 * - `remote`：ssh、scp、sftp、rsync 连线上的机器，`host` 是哪台。
 */
/** ssh、sftp、scp、rsync 带值的单字母选项。 */
const VALUED = { ssh: 'BbcDEeFIiJLlmOopQRSWw', sftp: 'BbcDFiJloPRSsX', scp: 'cDFiJloPSX', rsync: 'BefMT@' }
/**
 * 一条 ssh、scp、sftp、rsync 会连的主机：ssh、sftp 的目标，scp、rsync 写成“[用户@]主机:路径”或 xx:// 地址的那几个，
 * 加上先连的跳板机：-J、-o ProxyJump=，-o ProxyCommand= 和 rsync 的 -e、--rsh 里那条 ssh 连的。
 * 选项照各命令自己的读法：ssh 读到目标后接着读选项，再遇到不是选项的就是远端命令；sftp、scp 读到第一个不是选项的就不再读选项；rsync 的选项放哪都行。
 */
function remoteHosts(name, args) {
  const host = arg => /^(?:[a-z][\w+.-]*:\/\/)?(?:[^@\s/]+@)?([^@\s:/]+)/i.exec(arg)?.[1]
  const remote = arg => /^[a-z][\w+.-]*:\/\//i.test(arg) ? host(arg) : /^(?:[^@\s/:]+@)?([^@\s:/]+):/.exec(arg)?.[1]
  const viaSsh = command => { const [program = '', ...rest] = command.trim().split(/\s+/); return basename(program) === 'ssh' ? remoteHosts('ssh', rest) : [] }
  const hosts = []
  let target
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (name === 'rsync' && arg.startsWith('--')) {
      const rsh = arg === '--rsh' ? args[++i] ?? '' : arg.startsWith('--rsh=') ? arg.slice(6) : undefined
      if (rsh !== undefined) hosts.push(...viaSsh(rsh))
      continue
    }
    if (name === 'rsync' && !arg.startsWith('-')) { hosts.push(remote(arg)); continue }
    if (arg === '--' || !arg.startsWith('-')) {
      if (name === 'scp') { hosts.push(...args.slice(arg === '--' ? i + 1 : i).map(remote)); break }
      // ssh 读到目标之后再遇到的是远端命令。
      if (target !== undefined) break
      target = host(arg === '--' ? args[++i] ?? '' : arg)
      hosts.push(target)
      if (name === 'sftp' || arg === '--') break
      continue
    }
    // 一串单字母选项里带值的那个：在最后，值是下一个参数（-p 22）；不在最后，后面的字就是值（-p22、-oProxyJump=x）。
    const at = [...arg.slice(1)].findIndex(flag => VALUED[name].includes(flag))
    if (at < 0) continue
    const flag = arg[at + 1], value = at === arg.length - 2 ? args[++i] ?? '' : arg.slice(at + 2)
    const [, key = '', setting = ''] = /^(\w+)[\s=]+(.*)$/s.exec(value) ?? []
    if (flag === 'J') hosts.push(...value.split(',').map(host))
    if (flag === 'o' && /^proxyjump$/i.test(key)) hosts.push(...setting.split(',').map(host))
    if (flag === 'o' && /^proxycommand$/i.test(key)) hosts.push(...viaSsh(setting))
    if (flag === 'e' && name === 'rsync') hosts.push(...viaSsh(value))
  }
  return [...new Set(hosts.filter(Boolean))]
}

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
    if (group !== 'herdr' || sub !== 'follow' || args.includes('--stop')) return null
    const at = args.findIndex(arg => arg === '--pane' || arg.startsWith('--pane='))
    const pane = at === -1 ? undefined : args[at].includes('=') ? args[at].slice('--pane='.length) : args[at + 1]
    return pane ? { kind: 'follow', pane, what: `alma herdr follow --pane ${pane}` } : null
  }
  if (['ssh', 'scp', 'sftp', 'rsync'].includes(name)) {
    // 只记真正连的主机，是不是线上的机器到判断时按设置看。
    const hosts = remoteHosts(name, args)
    return hosts.length ? { kind: 'remote', hosts, what: words.join(' ') } : null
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
  if (args[i] === 'commit') return { kind: 'commit', dir, ...staging(args.slice(i + 1), COMMIT_VALUES), message: messageOf(args.slice(i + 1)), what: ['git', ...args].join(' ') }
  if (args[i] === 'add') return { kind: 'add', dir, ...staging(args.slice(i + 1), new Set()), what: ['git', ...args].join(' ') }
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
  const [remote, ...refspecs] = targets
  return { kind: 'push', dir, remote, refspecs, all: flags.has('--all') || flags.has('--mirror'), dry: flags.has('-n') || flags.has('--dry-run'),
    remove: flags.has('-d') || flags.has('--delete'), tags: flags.has('--tags'), force: flags.has('-f') || flags.has('--force') || flags.has('--force-with-lease'),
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
 * 标题哪里不合规矩：不合返回原因，合规矩返回 null。ship 也用它查合进默认分支的标题。
 * 只拦中文、不判断是不是英文（12-07 定）：这些仓库里 agent 只写中文或英文；判断语种要语言识别，只许 ASCII 也挡不住纯 ASCII 的外文，还误伤 —、→。
 */
export function titleProblem(title) {
  if (CJK.test(title)) return '用了中文'
  if (!TITLE.test(title)) return '不是 Conventional Commits 的写法'
  return null
}

/**
 * git add、git commit 这一下会把哪些文件放进提交：点了名的路径，和 `wide`（-A、-u、commit -a 这类不点名、整个工作区都算的）。
 * 只用来认“同一条命令里先提交文档再推 main”，认不准的一律算 wide，宁可照旧拦。
 */
function staging(args, values) {
  const paths = []
  let wide = false
  for (let j = 0; j < args.length; j++) {
    const arg = args[j]
    if (arg === '--') { paths.push(...args.slice(j + 1)); break }
    if (['-A', '--all', '-u', '--update', '--no-ignore-removal'].includes(arg) || arg.startsWith('--pathspec-from-file')) { wide = true; continue }
    if (arg.startsWith('--')) { if (values.has(arg)) j++; continue }
    if (arg.startsWith('-') && arg.length > 1) {
      // 短选项可以连写（-qam msg）：a 是整个工作区；m、F 这类带值的，值是剩下的字或下一个词。
      for (let k = 1; k < arg.length; k++) {
        if (arg[k] === 'a' || arg[k] === 'A' || arg[k] === 'u') wide = true
        if (values.has(`-${arg[k]}`)) { if (k === arg.length - 1) j++; break }
      }
      continue
    }
    paths.push(arg)
  }
  return { paths, wide }
}

function ghCommand(args) {
  const what = ['gh', ...args].join(' ')
  if (args[0] === 'pr' && args[1] === 'create') {
    const value = (short, long) => {
      const at = args.findIndex(arg => arg === short || arg === long)
      return at !== -1 ? args[at + 1] : args.find(arg => arg.startsWith(`${long}=`))?.slice(long.length + 1)
    }
    const head = value('-H', '--head'), title = value('-t', '--title')
    const repo = value('-R', '--repo')?.replace(/^(https:\/\/)?github\.com\//, '').replace(/\.git$/, '')
    const draft = args.includes('--draft') || args.includes('-d')
    return { kind: 'create', ...(repo === undefined ? {} : { repo }), ...(draft ? { draft: true } : {}), base: value('-B', '--base'), head: head?.includes(':') ? head.slice(head.indexOf(':') + 1) : head, ...(title === undefined ? {} : { title }), what }
  }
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
 * `look(目录)` 返回那个目录所在项目的情况：{ root, ops, stages, delivery(), branch(), base() }，后三个用到才去问 git。
 */
export function verdict(command, cwd, look, remote = remoteDelivery, owner = paneTicket, team = undefined) {
  let dir = cwd
  /** 这段命令里前面的 git add、git commit 会提交哪些文件，按仓库记：判断后面的推送时，还没生成的提交也算上。 */
  const pending = new Map()
  /** 这段命令里前面已经开了几个子会话：它们这会儿还没登记，也算在干活；前面开了统筹模式，后面的子会话就算在统筹模式里开的。 */
  let spawned = 0, started = false
  for (const words of Array.isArray(command) ? expand(command) : split(command).flatMap(expand)) {
    if (basename(words[0]) === 'cd') { dir = goTo(dir, words[1]); continue }
    if (basename(words[0]) === 'pushd' && words[1]) { dir = goTo(dir, words[1]); continue }
    if (look.standalone) {
      const at = basename(words[0]) === 'node' ? words.findIndex(word => basename(word) === 'bruma.mjs') : 0
      if (at >= 0 && /^bruma(?:\.mjs)?$/.test(basename(words[at]))) {
        const args = words.slice(at + 1).filter(arg => arg !== '--json' && arg !== '--')
        if (args[0] === 'project' && (args[1] === 'confirm' || args[1] === 'migrate' || (args[1] === 'register' && !args.includes('--draft')))) {
          return 'bruma 拦下了：Coding Agent 不能自行确认启用配置。请用户在 Bruma.app 点击「确认启用」或亲自在终端运行 bruma project confirm。起草请用 project register --draft。'
        }
      }
    }
    const found = classify(words)
    if (!found) continue
    if (found.kind === 'spawn') Object.assign(found, { before: spawned++, started })
    const at = found.dir ? goTo(dir, found.dir) : dir
    if (found.kind === 'add' || found.kind === 'commit') stage(pending, found, at, look)
    const reason = judge(found, at, look, remote, owner, pending, team)
    if (reason) return reason
    if (found.kind === 'start') started = true
  }
  return null
}

/** 记下 git add、git commit 要进提交的文件（相对仓库根目录）。 */
function stage(pending, found, dir, look) {
  const project = look(dir)
  if (!project) return
  const entry = pending.get(project.root) ?? { paths: new Set(), wide: false, committed: false }
  for (const path of found.paths) entry.paths.add(relative(project.root, resolve(dir, path)))
  entry.wide ||= found.wide
  entry.committed ||= found.kind === 'commit'
  pending.set(project.root, entry)
}

/**
 * 这段命令往接入交付的仓库推了哪些分支（`git push`、`gh pr create`），返回 [{ repo, branch, dir }]。
 * 不拦什么，只给打回交接用：PR 没过时按“仓库 + 分支”找回是哪个会话推的。删分支、只推标签、演练的不算。
 */
export function pushesIn(command, cwd, look) {
  let dir = cwd
  const found = []
  for (const words of Array.isArray(command) ? expand(command) : split(command).flatMap(expand)) {
    if (basename(words[0]) === 'cd' || basename(words[0]) === 'pushd') { if (words[1] || basename(words[0]) === 'cd') dir = goTo(dir, words[1]); continue }
    const name = basename(words[0] ?? '')
    const create = name === 'gh' && words[1] === 'pr' && words[2] === 'create'
    const git = name === 'git' ? gitCommand(words.slice(1)) : null
    const push = git?.kind === 'push' ? git : null
    // 改动要不要自动交付，由默认分支上的 delivery 配置决定；只有已启用的项目才记打回关联。
    const at0 = words.findIndex(word => /^bruma(\.mjs)?$/.test(basename(word)))
    const ship = at0 !== -1 && words[at0 + 1] === 'ship' && !words.includes('--dry')
    if (!create && !push && !ship) continue
    if (push && (push.dry || push.remove || push.all || (push.tags && !push.refspecs.length))) continue
    const at = push?.dir ? goTo(dir, push.dir) : dir
    const project = look(at)
    if (!project || project.delivery() === false) continue
    const repo = project.origin()
    if (!repo) continue
    const current = project.branch()
    let branches
    if (create) {
      const flag = words.findIndex(word => word === '-H' || word === '--head')
      const head = flag !== -1 ? words[flag + 1] : words.find(word => word.startsWith('--head='))?.slice('--head='.length)
      branches = [head?.includes(':') ? head.slice(head.indexOf(':') + 1) : head ?? current]
    } else branches = push?.refspecs.length ? push.refspecs.map(spec => target(spec, current, false)) : [current]
    for (const branch of branches) if (branch && !found.some(item => item.repo === repo && item.branch === branch)) found.push({ repo, branch, dir: project.root })
  }
  return found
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

/**
 * 这段命令把活派给了谁，返回派活登记的 key：`terminal:<终端>`。不拦什么，只给“上线后告诉派活方”用：往 herdr 会话里发话。
 * 统筹开的子会话不用在这里记：派活方从 Alma 的统筹登记里查（shipment.ts）。
 * 派到别的电脑（`--computer`）、别的机器的终端（`box/t3`）的不算：执行方只管这台 Mac。
 */
export function dispatchesIn(command) {
  const found = []
  for (const words of Array.isArray(command) ? expand(command) : split(command).flatMap(expand)) {
    const name = basename(words[0] ?? ''), args = words.slice(1)
    if (name === 'alma' && !flagValue(args, '--computer')) {
      const [group, sub] = operands(args)
      if (group === 'herdr' && (sub === 'send' || sub === 'run')) {
        const pane = flagValue(args, '--pane')
        if (pane && !pane.includes('/')) found.push(`terminal:${pane.replace(/^hc:/, '')}`)
      }
    } else if (name === 'hc' && args[0] === 'send') {
      const [to] = operands(args.slice(1))
      if (to && !to.includes('/')) found.push(`terminal:${to.replace(/^hc:/, '')}`)
    }
  }
  // 命令原文里的 shell 变量（`$2`、`$B`）看不到值，记下来对不上任何东西，不记。
  return [...new Set(found)].filter(key => !key.includes('$'))
}

/**
 * 放行的命令里派了活，要记的派活登记。只记 herdr 里的 Claude Code、Codex：派活方要有终端（`HC_TERMINAL_ID`）才能把结果发回去；
 * Alma 的输入不是这个格式（它派的由 Alma 自己跟），中台派的会话是执行方开的、这里看不到。派给自己的不算。
 */
export function dispatchRecords(input, env = process.env, at = new Date().toISOString()) {
  const self = env.HC_TERMINAL_ID
  const command = input?.tool_name === 'Bash' ? input.tool_input?.command : undefined
  if (!self || (typeof command !== 'string' && !Array.isArray(command))) return []
  const agent = input.turn_id ? 'codex' : 'claude'
  return dispatchesIn(command).filter(key => key !== `terminal:${self}`)
    .map(key => ({ key, dispatcher: self, agent, ...(typeof input.session_id === 'string' ? { session: input.session_id } : {}), at }))
}

/**
 * 谁派的活：先看开它的统筹（本机 herdr 里的统筹会话；Alma 对话当的统筹没有终端可发，不算），再看往这个终端发过话的（`dispatchOf` 读派活登记），
 * 最后看父终端（`hc run` 起的）。返回终端（`t37`）。ship 认派活方、记派活登记时找上游都用这一份。
 */
export async function dispatcherOf(worker, { threads = leadThreads, dispatchOf, parent }) {
  const lead = terminalOf(threads().find(thread => thread.ref === `herdr:hc:${worker}`)?.lead)
  if (lead && lead !== worker) return lead
  const found = dispatchOf(`terminal:${worker}`)
  if (found && found.dispatcher !== worker) return found.dispatcher
  const up = (await parent(`hc:${worker}`).catch(() => undefined))?.replace(/^hc:/, '')
  return up && up !== worker ? up : undefined
}

/** 一个会话的上游：派活方、派活方的派活方，一路往上；走回见过的会话就停。 */
export async function upstreamOf(worker, deps) {
  const seen = new Set()
  for (let at = await dispatcherOf(worker, deps); at && at !== worker && !seen.has(at); at = await dispatcherOf(at, deps)) seen.add(at)
  return seen
}

/** herdr 会话是在哪个会话里起的（`hc run` 的父终端，`hc:t37`）；查不到返回 undefined。 */
export function paneParent(pane, hc = HC()) {
  try {
    const parent = JSON.parse(execFileSync(hc, ['get', '--json', pane.replace(/^hc:/, '')], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })).parent
    return typeof parent === 'string' && parent ? `hc:${parent}` : undefined
  } catch { return undefined }
}

/**
 * 放行的派活记下是谁派的，上线后执行方把结果发回给它。往自己上游发的是回话、不是派活，不记：派活关系因此不成环，
 * 不然两个会话互相发过话就成了彼此的派活方，停下的话转来转去，还替用户回“提交”。handoff.mjs 缺了（没重装）就不记。
 */
export async function noteDispatches(input, { env = process.env, dir, threads = leadThreads, parent = async pane => paneParent(pane) } = {}) {
  const records = dispatchRecords(input, env)
  if (!records.length) return
  const handoff = await import('./handoff.mjs')
  const at = dir ?? handoff.handoffDir()
  const upstream = await upstreamOf(records[0].dispatcher, { threads, parent, dispatchOf: key => handoff.dispatchOf(key, at) })
  for (const record of records) if (!upstream.has(record.key.slice('terminal:'.length))) handoff.noteDispatch(record, at)
}

function goTo(dir, target) {
  if (!target) return homedir()
  if (target === '-') return dir
  if (target === '~' || target.startsWith('~/')) return join(homedir(), target.slice(1))
  return resolve(dir, target)
}

function judge(found, dir, look, remote, owner, pending = new Map(), team = undefined) {
  if (found.kind === 'board') {
    return `bruma 拦下了：\`${found.what}\`。Alma 看板停用了，多步任务用统筹派：先 \`alma lead start --goal "<目标>"\` 开统筹模式（开了以后只派不做），`
      + `再 \`alma lead spawn "<标题>" --file - <<'EOF'\` 开子会话（任务写全：目标、文件和约束、做到哪停、怎么验证），同时在干活的最多 ${MAX_THREADS} 个；`
      + '做完的 `alma lead archive #n`，bruma 30 分钟后归档它在侧栏的对话。统筹模式被用户关了的会话自己做，不重开。'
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
  if (found.kind === 'follow') {
    const ticket = owner(found.pane)
    if (!ticket) return null
    return `bruma 拦下了：\`${found.what}\`。这个 herdr 会话是中台派的工单 ${ticket}，由中台跟进，不用再跟一遍（两边都跟会重复通知，待决定也会绕过中台）。`
      + `进度用 \`bruma ticket ${ticket}\` 查；它停下等人时中台会发待决定。`
  }
  const project = look(dir)
  if (found.kind === 'remote') {
    // 只认设置里写的主机名：防的是忘，不防故意绕。
    const host = found.hosts.find(item => project?.production.includes(item))
    if (!host || !TICKET_BRANCH.test(project.branch() ?? '')) return null
    return `bruma 拦下了：\`${found.what}\`。中台派的工单没人在场，不连线上的机器（${host}），线上出了事没人兜：`
      + `查不下去要线上的日志或状态时，用 \`bruma report <单号> failed\` 写清要哪些数据、为什么，用户取来再接着做。`
  }
  if (['build', 'commit', 'worktree'].includes(found.kind)) {
    if (!project) return null
    if (project.standalone ? !project.registered : project.excluded || (found.kind !== 'build' && !project.workspace)) return null
  }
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
    // 项目根下的开发项目第一次提交前要建好 GitHub 私有仓库（独立模式允许纯本地 Git 项目正常提交）。
    if (!project.standalone && !look.standalone && project.remote?.() === '') {
      // 建在 gh 登录的账号下，不替你挑账号；只提醒它要在设置的 owners 里。
      const owners = project.owners?.length ? `（gh 登录的账号要是 ${project.owners.join('、')} 之一，不然同步和交付不认这个仓库）` : ''
      return `bruma 拦下了：\`${found.what}\`。${basename(project.root)} 还没有 origin：开发项目第一次提交前，先在仓库根目录跑 \`gh repo create ${basename(project.root)} --private --source . --remote origin\``
        + `建好 GitHub 上的私有仓库${owners}，再提交。接不接交付由用户定，要接时再跑 \`bruma init\`。`
    }
    // 独立模式看登记，中台看 origin 归属。看不到标题的（-F、编辑器、变量）不管。
    if (!project.standalone && !project.mine()) return null
    const title = titleOf(found.message)
    const problem = title === undefined ? null : titleProblem(title)
    if (!problem) return null
    return `bruma 拦下了：提交标题“${title}”${problem}。${TITLE_HINT}；正文也用英文。比如 \`feat: show usage by project\`、\`fix(sync): keep the cursor after a restart\`。`
  }
  if (found.kind === 'worktree') {
    // ~/Project 下只放项目本身：worktree 建在仓库里面的 .worktrees/（桌面版自己建的 .claude/worktrees/ 也行）。
    // 建在仓库旁边的话 boxci 把它当成另一个项目、Claude 要重新问信不信任、合并后也没人清。别处（临时目录、执行方的工作目录）不管。
    const target = found.path === '~' || found.path.startsWith('~/') ? join(homedir(), found.path.slice(1)) : resolve(found.dir ? resolve(dir, found.dir) : dir, found.path)
    const home = project.main()
    // 只管建到“放项目的那个目录”里的（仓库旁边、仓库里别的位置）。
    if (!target.startsWith(dirname(home) + '/')) return null
    if ([join(home, '.worktrees'), join(home, '.claude', 'worktrees')].some(inside => target.startsWith(inside + '/'))) return null
    return `bruma 拦下了：\`${found.what}\`。worktree 建在仓库里面的 .worktrees/ 下，不建在仓库旁边（~/Project 下只放项目本身）：`
      + `在 ${home} 里运行 \`git worktree add .worktrees/${basename(target)} ...\`。做完、PR 合并后用 \`git worktree remove\` 清掉。`
  }
  if (found.kind === 'create' && (project?.standalone || look.standalone)) {
    // 独立模式由 Coding Agent 负责创建或复用 PR，Hook 不拦截开 PR。
    return null
  }
  if (found.kind === 'merge') {
    const standalone = !!(project?.standalone || look.standalone)
    const hint = standalone && look.configHint?.(found.repo ?? project?.origin())
    if (hint) return `bruma 拦下了：合并前${hint}`
    const shipped = found.repo && found.repo.toLowerCase() !== project?.origin()?.toLowerCase() ? remote(found.repo) : shippedProject(project, remote)
    if (!shipped) return null
    if (standalone) {
      const target = found.repo ?? project?.origin()
      return `bruma 拦下了：\`${found.what}\`。这个项目已启用 Bruma CI/CD，请不要自行合并。${target ? `如尚未创建 PR，请先推送分支并创建 PR；已有 PR 可运行 \`bruma ship ${target}#<PR编号>\` 立即交给本机 Worker，也可以等待 Worker 定时扫描。` : '请先配置 GitHub origin 并创建 PR，再交给本机 Worker。'}`
    }
    return `bruma 拦下了：\`${found.what}\`。接入交付的项目由交付流程审查、检查后合并，agent 不自己合并；PR 转成正式就算开发完成，没过时意见会发回来。不是交付项目、确实要合并的，请用户自己合。`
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
    const hint = project.standalone && look.configHint?.(project.origin())
    if (hint) return `bruma 拦下了：不能直推 ${hit}。${hint}`
    if (!shippedProject(project, remote)) return null
    if (project.standalone) {
      const origin = project.origin()
      return `bruma 拦下了：\`${found.what}\`。接入 Bruma CI/CD 的项目不能直推 ${hit}；请先在功能分支提交、推送并创建或复用 PR，再运行 \`bruma ship ${origin ? `${origin}#<PR编号>` : '<owner/repo#PR>'}\` 交给本机 Worker（或等待 Worker 定时扫描），由 Worker 按项目规则决定免评估直通还是完整评估并合并。`
    }
    // 只改了 README 的提交直接推 main，不走 PR；强推、删分支、--all 不算。算不出来就照旧拦。
    const source = spec ? spec.replace(/^\+/, '').split(':')[0] || null : branch
    // 同一条命令里前面先提交再推（git add ROADMAP.md && git commit … && git push）：这时提交还没生成，要推的文件按前面 add、commit 的和已暂存的算。
    const queued = pending.get(project.root)
    const extra = queued?.committed && (source === 'HEAD' || source === '@' || source === branch)
      ? [...queued.paths, ...(project.staged(queued.wide) ?? ['（算不出来）'])] : []
    if (!found.all && !found.force && !found.remove && !spec?.startsWith('+') && source && project.docsOnly(source, hit, FREE_DOCS, extra)) return null
    return `bruma 拦下了：\`${found.what}\`。${basename(project.root)} 接入了交付，不能直接推到 ${hit}：改动都提交好之后跑 \`bruma ship\`，它按项目的规则算这次走哪条路——`
      + `小改动（没碰关键路径）测试通过后由它直接合入 ${hit}；其余的由它开 PR 交给交付，合并由交付流程做。`
      + `（只改 ${FREE_DOCS.join('、')} 的提交可以直接推 ${hit}，不能强推。）`
  }
  if (found.kind === 'create') {
    if (!shippedProject(project, remote)) return null
    // origin/HEAD 没设时 base() 是空字符串（比如从空仓库克隆的），当 main。
    const changed = project.changed(found.base || project.base() || 'main', found.head || project.branch())
    if (changed?.length && changed.every(file => DOCS.includes(file))) {
      return `bruma 拦下了：\`${found.what}\`。这条分支只改了文档（${changed.join('、')}），不单独开 PR：`
        + '改动提交好后跑 `bruma ship`，只改文档的由它直接合入。'
    }
    // 会话干活期间不开 PR（草稿也不开）：PR 只在用户说提交的那一刻由 bruma ship 开，而且只有要走完整流程的才开。
    // 中台派的工单（分支 bruma/<工单前8位>）没人在场，照旧直接开正式 PR。
    const branch = found.head || project.branch()
    if (TICKET_BRANCH.test(branch ?? '')) {
      // 工单的 PR 按标题压成一个提交合进默认分支，标题照提交的规矩写。
      const problem = found.title === undefined ? null : titleProblem(found.title)
      return problem ? `bruma 拦下了：PR 标题“${found.title}”${problem}。${TITLE_HINT}；PR 说明照旧用中文。` : null
    }
    return `bruma 拦下了：\`${found.what}\`。${basename(project.root)} 接入了交付，不用自己开 PR（草稿也不用）：改动先提交在自己的分支上，`
      + `用户说“提交”“做完了”时跑 \`bruma ship --body-file <说明文件>\`。只改文档、小改动它直接合入，不产生 PR；要走完整流程的它当场开 PR 交给交付。`
      + `说明写这个会话的全部改动：要做的事、怎么验证的、假设和放弃的方案（审查拿它当验收标准）。`
  }
  return null
}

/** 这个项目是否启用交付：默认分支只认有效的顶层 delivery；本机 ref 缺失或旧时才问 GitHub。 */
function shippedProject(project, remote) {
  const local = project?.delivery()
  if (local !== null) return !!local
  const repo = project.origin()
  return !!repo && remote(repo)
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

const tool = name => [...(process.env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin'].map(dir => join(dir, name)).find(path => path.startsWith('/') && existsSync(path)) ?? name

/** GitHub 上默认分支的 project.yml；gh 出错或没有文件都返回 null。 */
function remoteProject(repo) {
  if (!repo) return undefined
  try { return execFileSync(tool('gh'), ['api', `repos/${repo}/contents/${PROJECT_FILE}`, '-H', 'Accept: application/vnd.github.raw'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }) }
  catch (error) { return /404|Not Found/i.test(String(error?.stderr ?? '')) ? undefined : null }
}

/** GitHub 上默认分支的旧交付文件是否存在。 */
function remoteLegacyDelivery(repo) {
  try { execFileSync(tool('gh'), ['api', `repos/${repo}/contents/${LEGACY_DELIVERY_FILE}`, '--silent'], { stdio: 'ignore', timeout: 5000 }); return true } catch { return false }
}

/** 交付是否明确开启：默认分支有 project.yml 时只认它，只有旧文件时兼容旧配置。 */
export function remoteDelivery(repo) {
  if (!repo) return false
  const source = remoteProject(repo)
  if (source === null) return false
  if (source === undefined) return remoteLegacyDelivery(repo)
  return deliveryEnabled(source)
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
  look.standalone = true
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
  const main = projects ? realpathSync(mainOf(root)) : root
  const row = () => projects?.().find(p => p.path === main)
  const file = join(main, PROJECT_FILE)
  const source = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const ci = yamlSection(source, 'ci')
  const declared = stagesOf(ci ?? source)
  const boxci = declared.length ? declared : null
  let base
  const settings = localSettings()
  // 和设置里的项目根、排除的目录比用真实路径：那两项读出来就是真实路径（项目根可能是软链）。
  const real = (() => { try { return realpathSync(root) } catch { return root } })()
  const project = {
    root,
    /** 在设置排除的目录里（不算开发项目）。 */
    excluded: excluded(real, settings),
    /** 在项目根下：开发项目放这里。 */
    workspace: real.startsWith(settings.projects + '/'),
    /** 线上机器的主机名（设置里的 production）。 */
    production: settings.production,
    /** 你的 GitHub 账号（设置里的 owners）。 */
    owners: settings.owners,
    /** origin 在你的 GitHub 账号下。 */
    mine: () => ownedBy(project.remote(), settings.owners),
    /** origin 的地址；没有 origin 是空字符串，git 出错是 null。 */
    remote: () => { const out = git(root, ['remote']); return out === null ? null : out.split('\n').includes('origin') ? git(root, ['remote', 'get-url', 'origin']) ?? '' : '' },
    /** 主仓库的目录：当前目录是 worktree 时（.git 是个指向主仓库的文件），返回主仓库那个；否则就是 root。 */
    main: () => mainOf(root),
    standalone: !!projects,
    get registered() { return projects ? !!row() : undefined },
    get stages() { const stages = row()?.stages; return stages?.length ? stages : boxci },
    get box() { return row()?.stages?.length ? row().box : boxOf(ci ?? source) },
    /** 声明在本机跑的轻阶段。 */
    get local() { return row()?.stages?.length ? row().local : boxci?.length ? localOf(ci ?? source).filter(stage => boxci.includes(stage)) : [] },
    base: () => base ??= (git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']) ?? '').replace(/^origin\//, ''),
    // 分离 HEAD 时没有分支名，返回 null；刚 init 还没提交的也认得出分支名。
    branch: () => git(root, ['symbolic-ref', '--short', 'HEAD']),
    /** origin 指向的 GitHub 仓库（owner/name）。 */
    origin: () => /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(git(root, ['remote', 'get-url', 'origin']) ?? '')?.[1],
    /**
     * 从 `source` 推到对方 `target` 的那些提交（对方还没有的）是不是只改了 `files` 里的文件；没有提交、算不出来都当不是。
     * `extra` 是同一条命令里马上要提交、这会儿还没生成的文件。
     */
    docsOnly: (source, target, files, extra = []) => {
      const out = git(root, ['log', '--format=', '--name-only', `origin/${target}..${source}`])
      if (out === null) return false
      const changed = [...out.split('\n').filter(Boolean), ...extra]
      return changed.length > 0 && changed.every(file => files.includes(file))
    },
    /** 已经暂存的文件；`wide` 时连同工作区里改了的和没跟踪的（git add -A、commit -a 会带上的）。算不出来返回 null。 */
    staged: wide => {
      const outs = [git(root, ['diff', '--cached', '--name-only']),
        ...(wide ? [git(root, ['diff', '--name-only', 'HEAD']), git(root, ['ls-files', '--others', '--exclude-standard'])] : [])]
      return outs.includes(null) ? null : outs.flatMap(out => out.split('\n').filter(Boolean))
    },
    /** 分支 `head` 比 `base` 多改了哪些文件；算不出来返回 null。 */
    changed: (base, head) => {
      if (!head) return null
      const out = git(root, ['diff', '--name-only', `origin/${base}...${head}`])
      return out === null ? null : out.split('\n').filter(Boolean)
    },
    /** 独立 Worker 以本机登记为准；旧执行路径仍按默认分支的 GitHub 配置判断。 */
    delivery: () => {
      if (projects) return !!row()?.delivery
      const refName = git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
      const candidates = refName ? [refName.replace(/^origin\//, '')] : ['main', 'master']
      const base = candidates.find(name => git(root, ['rev-parse', '--verify', `refs/remotes/origin/${name}`]) !== null)
      if (base) {
        const ref = `origin/${base}`
        if (git(root, ['cat-file', '-e', `${ref}:${PROJECT_FILE}`]) !== null) {
          if (deliveryEnabled(git(root, ['show', `${ref}:${PROJECT_FILE}`]) ?? '')) return true
          const local = existsSync(join(root, PROJECT_FILE)) ? readFileSync(join(root, PROJECT_FILE), 'utf8') : ''
          return project.branch() !== base && deliveryEnabled(local) ? null : false
        }
        if (git(root, ['cat-file', '-e', `${ref}:${LEGACY_DELIVERY_FILE}`]) !== null) return true
        return project.origin() || existsSync(join(root, PROJECT_FILE)) || existsSync(join(root, LEGACY_DELIVERY_FILE)) ? null : false
      }
      return project.origin() || existsSync(join(root, PROJECT_FILE)) || existsSync(join(root, LEGACY_DELIVERY_FILE)) ? null : false
    },
  }
  return project
}

/** 这段命令里有没有要管的事；没有就不用费事去查它在哪个目录跑。 */
export function suspicious(command) {
  return (Array.isArray(command) ? expand(command) : split(command).flatMap(expand)).some(words => classify(words) !== null)
}

/** hook 的 PATH 里未必有 hc，所以先找家目录下装的那个。 */
const HC = () => existsSync(join(homedir(), '.local', 'bin', 'hc')) ? join(homedir(), '.local', 'bin', 'hc') : 'hc'

/**
 * 一个 herdr 会话是不是中台派的：是就返回工单短编号（会话上的 `bruma.ticket` 标签），不是或查不到返回 null。
 */
export function paneTicket(pane, hc = HC()) {
  try {
    const out = execFileSync(hc, ['get', '--json', pane.replace(/^hc:/, '')], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })
    const ticket = JSON.parse(out).labels?.['bruma.ticket']
    return typeof ticket === 'string' && ticket ? ticket : null
  } catch { return null }
}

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

/**
 * Alma 的项目线程（比如 acme）在项目目录里跑 Bash，但 hook 的输入里只有线程编号、没有目录。
 * 按线程编号问 Alma 的本机接口：线程属于哪个项目，项目在哪个目录。查不到返回 undefined，照旧当在家目录。
 */
export async function almaWorkspace(threadId, base = process.env.ALMA_API_URL ?? 'http://localhost:23001', send = fetch) {
  const get = async path => {
    const response = await send(`${base.replace(/\/+$/, '')}${path}`, { signal: AbortSignal.timeout(1000) })
    return response.ok ? response.json() : undefined
  }
  try {
    // 从线程列表按编号取，只回线程本身；单个线程的详情接口连全部消息一起回，主对话有几 MB，Alma 忙时 1 秒取不完。
    // 按编号再找一遍：Alma 哪天不认 `ids` 回了整个列表，也不会拿错线程。
    const threads = await get(`/api/threads?ids=${encodeURIComponent(threadId)}`)
    const thread = Array.isArray(threads) ? threads.find(item => item?.id === threadId) : undefined
    if (typeof thread?.workspaceId !== 'string') return undefined
    const workspace = await get(`/api/workspaces/${encodeURIComponent(thread.workspaceId)}`)
    return typeof workspace?.path === 'string' && isAbsolute(workspace.path) ? workspace.path : undefined
  } catch { return undefined }
}

// ---- 作为 hook 运行 ----

/** 单引号包起来给 shell。 */
const quote = text => `'${text.replace(/'/g, `'\\''`)}'`

/**
 * 读 hook 的输入，返回要怎么回：`{ code, stdout, stderr }`。
 * Claude Code 和 Codex：退出码 2，原因写 stderr，agent 看得到。
 * Alma：拦下时 agent 只看到“被插件 hook 取消”，看不到原因；所以改写这条命令，让它打印原因并以非零退出，原因就作为命令输出回到 agent。
 */
export function respond(input, look = lookAt, log = () => {}, workspace = undefined, remote = remoteDelivery, owner = paneTicket, team = teamOf) {
  const alma = input?.hook === 'tool.willExecute'
  const tool = alma ? input.input?.tool : input?.tool_name
  if (tool !== 'Bash') return { code: 0 }
  const args = alma ? input.input?.args : input.tool_input
  const command = args?.command
  if (typeof command !== 'string' && !Array.isArray(command)) return { code: 0 }
  const context = alma ? input.input?.context : undefined
  const cwd = typeof input.cwd === 'string' ? input.cwd : typeof context?.cwd === 'string' ? context.cwd : workspace ?? homedir()
  const self = alma ? (typeof context?.threadId === 'string' ? `alma:${context.threadId}` : undefined)
    : process.env.HC_TERMINAL_ID ? `herdr:hc:${process.env.HC_TERMINAL_ID}` : undefined
  const reason = verdict(command, cwd, look, remote, owner, team(self))
  if (!reason) return { code: 0 }
  log({ agent: alma ? 'alma' : input.hook_event_name ? (input.turn_id ? 'codex' : 'claude') : 'unknown', cwd, command, reason })
  if (alma) return { code: 0, stdout: JSON.stringify({ decision: 'allow', updatedInput: { args: { ...args, command: `printf '%s\\n' ${quote(reason)} >&2; exit 1` } } }) }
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
  // Alma 只给线程编号：命令可疑时才去问它这个线程在哪个项目目录。
  const alma = input?.hook === 'tool.willExecute' ? input.input : undefined
  if (alma && workerMode(readExecutor()) === 'standalone') return 0
  const settings = readExecutor()
  const local = workerMode(settings) === 'standalone' ? localLook(settings) : undefined
  const look = local?.look ?? lookAt
  const remote = local?.remote ?? remoteDelivery
  const workspace = alma?.tool === 'Bash' && typeof alma.context?.threadId === 'string' && typeof alma.context.cwd !== 'string' && suspicious(alma.args?.command ?? '')
    ? await almaWorkspace(alma.context.threadId) : undefined
  const { code, stdout, stderr } = respond(input, look, log, workspace, remote)
  if (code === 0 && !alma) {
    await notePushes(input, look).catch(() => {})
    await noteDispatches(input).catch(() => {})
  }
  if (stdout) process.stdout.write(`${stdout}\n`)
  if (stderr) process.stderr.write(`${stderr}\n`)
  return code
}

/** 放行的推送记下是哪个会话推的（Claude Code、Codex），打回时交回给它。handoff.mjs 缺了（没重装）就不记。 */
async function notePushes(input, look = lookAt) {
  const command = input?.tool_name === 'Bash' ? input.tool_input?.command : undefined
  if ((typeof command !== 'string' && !Array.isArray(command)) || typeof input.session_id !== 'string' || typeof input.cwd !== 'string') return
  const found = pushesIn(command, input.cwd, look)
  if (!found.length) return
  const { notePush } = await import('./handoff.mjs')
  const agent = input.turn_id ? 'codex' : 'claude'
  for (const { repo, branch, dir } of found) {
    notePush({ repo, branch, agent, session: input.session_id, ...(typeof input.transcript_path === 'string' ? { transcript: input.transcript_path } : {}),
      cwd: dir, host: process.env.BRUMA_HOST ?? 'mac', at: new Date().toISOString() })
  }
}

// 被直接运行时才当 hook 跑（测试里是被导入）。比真实路径：macOS 的临时目录、家目录下的软链会让同一个文件有两种写法。
const direct = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (process.argv[1] && direct()) {
  main().then(code => { process.exitCode = code }, () => { process.exitCode = 0 })
}
