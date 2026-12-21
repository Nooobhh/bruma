/**
 * 从检查、发布的完整输出里挑出真正的失败：哪个测试没过、哪条报错、哪一步以什么退出码退出。
 * 通知要在手机首屏看清楚是什么坏了，日志末尾几行常被被测程序打的 INFO 日志占满，所以不取尾巴，按失败的样子找。
 */

/** 通知里失败摘要最多几行、每行最多几个字、总共最多几个字。 */
export const DIGEST_LINES = 14
const LINE_CHARS = 200
const DIGEST_CHARS = 1500
/** 一个失败块（比如 Go 的 `--- FAIL:`）后面最多带几行说明。 */
const CONTEXT_LINES = 6

export interface Digest {
  /** 认出了具体的失败测试或报错。 */
  found: boolean
  /** 摘要的行，已限长。 */
  lines: string[]
  /** 没列出的失败还有几处。 */
  more: number
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g
/** 行首的时间戳：日期、时间（可带小数），时区可以是 Z、+08:00、-0800 或不写。噪声和报错两边共用这一份。 */
const STAMP = String.raw`^\s*\d{4}[-/]\d\d[-/]\d\d[T ][\d:.,]+(?:\s?(?:Z|[+-]\d\d:?\d\d))?\s+`
/** 程序自己打的日志：INFO、DEBUG、WARN 这些级别一律当噪声。 */
const NOISE = [
  /^\s*\{.*"(level|severity)"\s*:\s*"(info|debug|trace|warn|warning|notice)"/i,
  new RegExp(`${STAMP}\\[?(INFO|DEBUG|TRACE|WARN|WARNING|NOTICE)\\]?[\\s:]`, 'i'),
  /^\s*\[(INFO|DEBUG|TRACE|WARN|WARNING|NOTICE)\]/i,
  /\blevel=(info|debug|trace|warn|warning|notice)\b/i,
  /^\S+: \d{4}\/\d\d\/\d\d \d\d:/, // 带前缀的 Go log：`redis: 2026/11/17 00:54:40 …`
]
const noisy = (line: string) => NOISE.some(pattern => pattern.test(line))
/**
 * ERROR 级别的日志和以 error 开头的行：不算认出了失败（测试里常故意触发），但也不是噪声，
 * 认不出具体失败时优先留着它们：发布脚本这类输出里，它往往就是唯一的原因。
 */
const ERRORISH = [
  /^\s*\{.*"(level|severity)"\s*:\s*"(error|fatal|critical|panic|alert|emergency)"/i,
  new RegExp(`${STAMP}\\[?(ERROR|FATAL|CRITICAL|PANIC)\\]?[\\s:]`, 'i'),
  /^\s*\[(ERROR|FATAL|CRITICAL)\]/i,
  /\blevel=(error|fatal|critical|panic)\b/i,
  /^\s*(error|fatal|critical)\b[:\s]/i,
]
const errorish = (line: string) => ERRORISH.some(pattern => pattern.test(line))

/** 失败的开头：后面缩进的几行是它的说明。按测试框架和语言列。 */
const TEST_BLOCK = [
  /^\s*--- FAIL: /, // Go 测试
  /^panic: /, // Go panic
  /^not ok \d+ /, // node --test、TAP
  /^\s*(FAIL|×|✗|✕) +\S/, // vitest、jest（不含 Go 的 `FAIL\t包`，下面单列）
  /^test \S+ \.\.\. FAILED$/, // cargo test
  /^thread '.*' panicked at/, // Rust panic
  /^FAILED \S/, // pytest 汇总
  /^E\s{2,}\S/, // pytest 断言
  /^\s*AssertionError\b/,
]
export const failedTest = (output: string): boolean => output.replace(ANSI, '').split(/\r?\n/).some(line => TEST_BLOCK.some(pattern => pattern.test(line)))
const BLOCK = [
  ...TEST_BLOCK,
  /^error(\[E\d+\])?: /, // rustc
  /^\s*(TypeError|ReferenceError|SyntaxError|RangeError)\b/, // JS 报错
  /^Traceback \(most recent call last\)/, // Python
]
/** 单行就说明问题的失败。 */
const SINGLE = [
  /^FAIL\t\S+/, // Go 包失败：FAIL\tgithub.com/x/y\t1.2s
  /^\S+\.go:\d+:\d+: \S/, // Go 编译错误
  /^\S+\.(ts|tsx|js|mjs|vue)\(\d+,\d+\): error TS\d+/, // tsc
  /^\S+\.(ts|tsx|js|mjs|vue):\d+:\d+ - error TS\d+/, // tsc pretty
  /^npm ERR! /, /^ERR_PNPM_\w+/, /^error Command failed/, // 包管理器
  /: command not found$/, /^bash: .*: No such file or directory$/, /^Killed\b/, /^fatal: /, // shell、git
  /^boxci: /, // boxci 自己的错
]
/** 退出原因：boxci 记的哪一步、什么退出码。 */
const EXIT = /^\s*(\S+ \d+: 失败（退出码 \d+）.*|失败（退出码 \d+）.*|.*exit (status|code) \d+.*)$/

const clip = (line: string) => {
  const flat = line.replace(/\t/g, ' ').replace(/\s+$/, '')
  return [...flat].length > LINE_CHARS ? `${[...flat].slice(0, LINE_CHARS).join('')}…` : flat
}

/**
 * 从完整输出里提取失败摘要：先找失败的测试、编译错误、panic 这类，带上紧跟的几行说明（跳过夹在中间的日志），
 * 再加上退出原因；都没有时 `found` 为 false，给去掉日志噪声后的最后几行。
 */
export function digest(output: string): Digest {
  const all = output.replace(ANSI, '').split(/\r?\n/).map(line => line.replace(/\r/g, ''))
  const picked: string[][] = []
  const seen = new Set<string>()
  let exit: string | undefined
  // boxci 的完整日志里每一步结束有一行标记，退出码不是 0 的就是退出原因。
  for (const line of all) {
    const mark = /^::boxci:: end (\S+) (\d+) (\d+) (\d+)$/.exec(line)
    if (mark && mark[3] !== '0') exit = `${mark[1]} 第 ${mark[2]} 步失败（退出码 ${mark[3]}），${mark[4]} 秒`
  }
  const lines = all.filter(line => line.trim() && !line.startsWith('::boxci::'))
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (noisy(line)) continue
    if (EXIT.test(line)) { exit = line.trim(); continue }
    if (BLOCK.some(pattern => pattern.test(line))) {
      const block = [line]
      // 说明是缩进的行（Go 的断言、node 的 YAML、pytest 的 E 行、Python 的栈）；中间夹的日志跳过，遇到不缩进的正文就停。
      for (let next = index + 1; next < lines.length && block.length <= CONTEXT_LINES; next++) {
        const follow = lines[next]!
        if (noisy(follow)) continue
        if (!/^\s/.test(follow) && !/^E\s{2,}/.test(follow)) break
        block.push(follow)
        index = next
      }
      add(block)
      continue
    }
    if (SINGLE.some(pattern => pattern.test(line))) add([line])
  }
  function add(block: string[]) {
    const id = block[0]!.trim().replace(/\(\d+(\.\d+)?m?s\)$/, '')
    if (seen.has(id)) return
    seen.add(id)
    picked.push(block)
  }
  // 行数、每行字数、总字数的预算：认出没认出都一样，退出原因总是留着、占一份。
  const tail = exit ? [clip(exit)] : []
  const room = { lines: DIGEST_LINES - tail.length, chars: DIGEST_CHARS - tail.reduce((sum, line) => sum + line.length + 1, 0) }
  const size = (part: string[]) => part.reduce((sum, line) => sum + line.length + 1, 0)
  if (!picked.length) {
    // 认不出：报错的行（最后几条）和去掉噪声后的最后几行，按原来的先后排；放不下时先丢只是“最后几行”的，再丢早的报错。
    const kept = lines.map((line, index) => ({ line: clip(line), index, error: errorish(line) })).filter(item => !noisy(lines[item.index]!) && !EXIT.test(item.line))
    const errors = kept.filter(item => item.error).slice(-6)
    const last = kept.slice(-8)
    const chosen = [...new Map([...errors, ...last].map(item => [item.index, item])).values()].sort((a, b) => a.index - b.index)
    const over = () => chosen.length > room.lines || size(chosen.map(item => item.line)) > room.chars
    while (over() && chosen.some(item => !item.error)) chosen.splice(chosen.findIndex(item => !item.error), 1)
    while (over()) chosen.shift()
    return { found: false, lines: [...chosen.map(item => item.line), ...tail], more: 0 }
  }
  // 按块放，放不下的整块不放、记个数：半个失败块比没有还难懂。
  const out: string[] = []
  let more = 0
  for (const block of picked) {
    const clipped = block.map(clip)
    if (out.length + clipped.length > room.lines || size(out) + size(clipped) > room.chars) { more++; continue }
    out.push(...clipped)
  }
  if (!out.length) { out.push(...picked[0]!.slice(0, 3).map(clip)); more = picked.length - 1 }
  return { found: true, lines: [...out, ...tail], more }
}

/** boxci 打印的完整日志路径（`  日志 /…/run.log`）。 */
export function logPath(output: string): string | undefined {
  return /^\s*日志 (\/\S+)\s*$/m.exec(output.replace(ANSI, ''))?.[1]
}

/**
 * 给通知和原会话看的失败说明：摘要放在代码块里（Alma 会把单个换行并掉，代码块里不会），认不出时如实说，
 * 末尾给完整日志在哪。`full` 是完整日志（读得到时），否则就用命令输出。
 */
export function describeFailure(output: string, full?: string, log?: string): string {
  const found = digest(full ?? output)
  const block = (lines: string[]) => `\`\`\`\n${lines.join('\n').replace(/```/g, "'''")}\n\`\`\``
  const parts = found.found
    ? [`失败的地方：`, block(found.lines), ...(found.more ? [`还有 ${found.more} 处失败没列出，看完整日志。`] : [])]
    : [`没认出是哪个测试没过，下面是输出里的报错和最后几行（已去掉 INFO、DEBUG、WARN 日志）：`, ...(found.lines.length ? [block(found.lines)] : ['（输出是空的）'])]
  return [...parts, ...(log ? [`完整日志：\`${log}\``] : [])].join('\n\n')
}
