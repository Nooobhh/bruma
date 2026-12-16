/**
 * 推送前查私有词：公开仓库里分支一推、PR 一开就公开了，合并前再查就晚了，所以在推送这一刻查。
 * `bruma hooks install` 只往 GitHub 上公开的仓库的 `.git/hooks/pre-push` 装一个包装（见 mac/cli/push-check.ts），由它跑这个文件；
 * 词表是本机的 `~/.config/bruma/private-words.txt`（一行一个，空行和 # 开头的不算，不分大小写、按子串找）。
 * 查要推上去、远端还没有的提交：提交信息、加上的行、这次新出现的路径（含空文件）；附注标签查它的说明。删掉的行、原来就有的路径不查。
 * 只装在公开仓库，所以词表不见了、git 出错都拦下：宁可拦错一次，不漏出去。只用 Node 自带模块。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const wordsFile = (home = homedir()) => join(home, '.config', 'bruma', 'private-words.txt')
/** 装进仓库的 pre-push 里带这一行，认“是 bruma 装的”。 */
export const MARKER = '# bruma: private-words'
/** 装进 `.git/hooks/pre-push` 的内容：node 和脚本都写绝对路径（执行方起 git 时 PATH 只有系统目录）。 */
export const hookScript = (node, script) => `#!/bin/sh\n${MARKER}：bruma hooks install 装的。这个仓库在 GitHub 上是公开的，推之前查私有词（~/.config/bruma/private-words.txt）；bruma hooks remove 摘掉。\nexec "${node}" "${script}" "$@"\n`

/** 读词表；没有这个文件返回 null。 */
export function readWords(home = homedir()) {
  let text
  try { text = readFileSync(wordsFile(home), 'utf8') } catch { return null }
  return [...new Set(text.split('\n').map(line => line.trim().toLowerCase()).filter(line => line && !line.startsWith('#')))]
}

/** 一段文字里出现的词，每行一条：`{ word, line }`。 */
export function findWords(words, text) {
  const hits = []
  for (const line of String(text ?? '').split('\n')) {
    const lower = line.toLowerCase()
    for (const word of words) if (lower.includes(word)) hits.push({ word, line: line.trim() })
  }
  return hits
}

const ZERO = /^0+$/
/**
 * 一次推送里有哪些私有词。`git(args)` 跑 git 返回标准输出；`remote` 是 pre-push 拿到的第一个参数（远端名，直接推地址时是地址）；
 * `input` 是 pre-push 的标准输入，每行“本地 ref 本地 sha 远端 ref 远端 sha”。返回 `{ commit, where, word, line }`。
 */
export function scanPush(git, remote, input, words) {
  const hits = [], seen = new Set()
  const add = (commit, where, text) => {
    for (const { word, line } of findWords(words, text)) {
      const key = `${commit}\0${where}\0${word}\0${line}`
      if (!seen.has(key)) { seen.add(key); hits.push({ commit, where, word, line }) }
    }
  }
  for (const row of input.split('\n')) {
    const [ref, sha] = row.trim().split(/\s+/)
    if (!ref || !sha || ZERO.test(sha)) continue
    if (git(['cat-file', '-t', sha]).trim() === 'tag') {
      const body = git(['cat-file', '-p', sha])
      add(sha, `标签 ${ref.replace(/^refs\/tags\//, '')} 的说明`, body.slice(body.indexOf('\n\n') + 2))
    }
    // 远端已经有的（远端名下的跟踪分支能到的）不再查；直接推地址时没有跟踪分支，整段历史都查。
    const range = [sha, '--not', `--remotes=${remote}`]
    // 新出现的路径（改名算删旧加新）：-z 给原样的路径，空文件也在；没有新文件的提交不出现。
    for (const chunk of git(['log', '--no-renames', '--diff-filter=A', '--name-only', '-z', '--format=%x01%H', ...range]).split('\x01').slice(1)) {
      const [commit, ...paths] = chunk.split('\0')
      for (const path of paths.map(item => item.replace(/^\n/, '')).filter(Boolean)) add(commit, '文件路径', path)
    }
    const log = git(['-c', 'core.quotePath=false', 'log', '-p', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--format=%x01%H%n%B%x02', ...range])
    for (const chunk of log.split('\x01').slice(1)) {
      const commit = chunk.slice(0, chunk.indexOf('\n'))
      const end = chunk.indexOf('\x02')
      add(commit, '提交信息', chunk.slice(commit.length + 1, end))
      // `diff --git` 到第一个 `@@` 之间是文件头（`+++ b/…` 标出是哪个文件），之后的 + 行才是加上的内容。
      let file = '', header = false
      for (const line of chunk.slice(end + 1).split('\n')) {
        if (line.startsWith('diff --git ')) header = true
        else if (line.startsWith('@@')) header = false
        else if (header) { if (line.startsWith('+++ ')) file = line.slice(4).replace(/^"?b\//, '').replace(/"$/, '') }
        else if (line.startsWith('+')) add(commit, file, line.slice(1))
      }
    }
  }
  return hits
}

/** 拦下时说的话：最多列 20 处。 */
export function report(hits, file = wordsFile()) {
  const shown = hits.slice(0, 20).map(hit => `  ${hit.commit.slice(0, 7)} ${hit.where}：“${hit.word}”  ${[...hit.line].slice(0, 100).join('')}`)
  return [`bruma：这个仓库在 GitHub 上是公开的，要推的内容里有私有词（词表 ${file}），没推：`, ...shown,
    ...(hits.length > 20 ? [`  ……还有 ${hits.length - 20} 处`] : []),
    '改掉再推：文件里的改了再提交，提交信息里的用 git commit --amend 或 git rebase 改写。词表里的词确实该公开，就从词表删掉。'].join('\n')
}

const direct = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (process.argv[1] && direct()) {
  try {
    const words = readWords()
    if (!words) { process.stderr.write(`bruma：这个仓库在 GitHub 上是公开的，推之前要查私有词，但词表 ${wordsFile()} 不见了，没推：把词表放回去再推（不再需要查就跑 bruma hooks remove）。\n`); process.exit(1) }
    const input = readFileSync(0, 'utf8')
    const git = args => { const run = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 30 }); if (run.status !== 0) throw new Error(`git ${args.slice(0, 3).join(' ')} 失败：${(run.stderr || run.error?.message || '').trim().slice(0, 200)}`); return run.stdout }
    const hits = scanPush(git, process.argv[2] ?? 'origin', input, words)
    if (hits.length) { process.stderr.write(report(hits) + '\n'); process.exit(1) }
  } catch (error) {
    process.stderr.write(`bruma：推之前查私有词出错了，没推（这个仓库在 GitHub 上是公开的，查不了宁可不推）：${error instanceof Error ? error.message : error}\n`)
    process.exit(1)
  }
}
