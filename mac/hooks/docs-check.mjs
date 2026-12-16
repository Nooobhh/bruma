#!/usr/bin/env node
/**
 * 四件套自审提醒：Claude Code 改了项目根（默认 ~/Project，见 settings.mjs）下的 CLAUDE.md、README.md、README.zh-CN.md、ROADMAP.md 之后（PostToolUse），
 * 提醒它按 docs-contract 技能自审这次改的部分。规则只在技能里一份，这里只指过去；同一个文件一个会话只提醒一次。
 *
 * 由 `bruma hooks install` 复制到 ~/.local/share/bruma/docs-check.mjs（连同 settings.mjs）再挂上，所以只用 Node 自带的模块；改了要重装。
 * 出任何错都不出声、不拦。
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localSettings } from './settings.mjs'

/** 文件的真实路径（项目根是软链时和设置里的一样是链到的地方）；文件不在就原样。 */
const real = path => { try { return realpathSync(path) } catch { return path } }

export const FOUR = ['CLAUDE.md', 'README.md', 'README.zh-CN.md', 'ROADMAP.md']

/** hook 的输入 → 要注入的提醒（JSON）；不用提醒就是空串。`seen` 下按会话记着提醒过哪些文件（系统临时目录，过几天自己清）。 */
export function remind(input, { home = homedir(), seen = join(tmpdir(), 'bruma-docs-check') } = {}) {
  const file = input?.tool_input?.file_path
  if (typeof file !== 'string' || !FOUR.includes(basename(file)) || !real(file).startsWith(localSettings(home).projects + sep)) return ''
  const session = typeof input.session_id === 'string' ? input.session_id.replace(/[^\w-]/g, '') : ''
  if (session) {
    const record = join(seen, session)
    let done = []
    try { done = readFileSync(record, 'utf8').split('\n').filter(Boolean) } catch {}
    if (done.includes(file)) return ''
    mkdirSync(seen, { recursive: true })
    writeFileSync(record, [...done, file].join('\n'))
  }
  const name = basename(file)
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext:
    `你刚改了 ${file}（项目四件套）。按 docs-contract 技能自审这次改的部分（还没加载就先加载）：` +
    `有违规向用户报告「${name}:行号 → 规则 → 建议」，不自己改；没有就一句「[四件套审核] ${name} 通过」。` +
    '这个会话里再改这个文件不会再提醒，照同样的标准写。' } })
}

// 被直接运行时才当 hook 跑（测试里是被导入）。比真实路径：macOS 的临时目录、家目录下的软链会让同一个文件有两种写法。
const direct = () => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } }
if (process.argv[1] && direct()) {
  try { const out = remind(JSON.parse(readFileSync(0, 'utf8'))); if (out) process.stdout.write(out) } catch {}
  process.exitCode = 0
}
