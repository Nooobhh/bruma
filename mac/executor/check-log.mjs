import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { digest, failedTest } from './failure.ts'

const keep = 50
const logName = /^\d{13}-pr\d+-[a-f0-9]{8}-[a-f0-9]{8}\.run\.log$/

function save(settingsPath, task, bytes) {
  const data = dirname(settingsPath), dir = join(data, 'check-logs')
  const name = `${Date.now()}-pr${task.number}-${task.head.slice(0, 8)}-${randomUUID().slice(0, 8)}.run.log`
  if (!logName.test(name)) throw Error('检查日志标识无效')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, name), bytes, { flag: 'wx', mode: 0o600 })
  try {
    const older = readdirSync(dir).filter(file => file !== name && logName.test(file)).sort().reverse()
    for (const file of older.slice(keep - 1)) rmSync(join(dir, file), { force: true })
  } catch { console.error('[bruma check] 旧日志清理失败') }
  // 自定义数据目录只给相对 executor.json 的位置，不公开任意父目录名。
  const root = data === join(homedir(), '.local/share/bruma') ? '~/.local/share/bruma' : '<executor.json 所在目录>'
  return `${root}/check-logs/${name}`
}

// digest 的缩进上下文和未识别时的尾行都可能含私密输出。只取测试标题、错误类型和诊断编号。
export function publicSummary(output) {
  const { found, lines } = digest(output)
  if (!found) return []
  const host = hostname().toLowerCase()
  const hostShort = host.split('.')[0]
  const unsafe = /(?:^|[\s(['"=])(?:\/Users\/|\/home\/|\/private\/|[A-Za-z]:[\\/](?:Users|home)[\\/])/i
  const credential = /(?:token|secret|password|passwd|api[_ -]?key|authorization|bearer|cookie)\s*[:=]|(?:gh[pousr]_|github_pat_|sk-|AKIA)[A-Za-z0-9_-]{8,}|https?:\/\/[^\s/@:]+:[^\s/@]+@/i
  const result = []
  for (const line of lines) {
    const title = line.trim()
    const code = /\berror (TS\d+)\b|^error\[(E\d+)\]|^(AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|panic|fatal|error|boxci)\b/.exec(title)
    if (code) { result.push(code[0]); continue }
    if (!/^(?:--- FAIL: |not ok \d+ |FAIL\s+|[×✗✕] |FAILED |test .+ \.\.\. FAILED$|npm ERR! |ERR_PNPM_)/.test(title)) continue
    const pytest = /^FAILED\s+(\S+?)(?:\s+-.*)?$/.exec(title)
    const name = (pytest ? `FAILED ${pytest[1]}` : title.replace(/ \([\d.]+m?s\)$/, '')).slice(0, 160)
    const lower = name.toLowerCase()
    if (/[\x00-\x1f\x7f-\x9f]/.test(name) || /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/.test(name) || unsafe.test(name) || credential.test(name) ||
        (hostShort.length > 2 && lower.includes(hostShort)) || (host.length > hostShort.length && lower.includes(host))) continue
    result.push(name)
  }
  return [...new Set(result)]
}

export function checkReport(file, settingsPath, task, step) {
  const summary = [`${step.stage} 第 ${step.index} 步失败（退出码 ${Number(step.code)}）`]
  let bytes
  try { bytes = readFileSync(file) } catch { return { message: '检查未跑通', summary } }
  let log
  try { log = save(settingsPath, task, bytes) } catch { console.error('[bruma check] 完整日志保存失败') }
  const output = bytes.toString('utf8')
  const message = failedTest(output) ? '测试失败' : '检查未跑通'
  return { message, summary: [...publicSummary(output), ...summary], log }
}
