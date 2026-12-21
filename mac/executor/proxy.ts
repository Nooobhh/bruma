/**
 * 跟随 macOS 的系统代理。执行方跑在 Alma 进程里，Alma 从桌面启动、没有代理环境变量；
 * git、gh、codex 又不读系统代理设置，只认环境变量，于是直连 github.com，时通时断。
 * 这里把系统代理（scutil --proxy）读成环境变量，交给执行方起的命令：系统代理开着就走，关了就直连。
 */
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

// launchd 的 PATH 只有系统目录。只读本机元数据的 Git 不需要查询系统代理。
export const PATH = [join(homedir(), '.local/bin'), join(homedir(), '.local/share/npm/bin'), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? '/usr/bin:/bin'].join(':')
export const childEnv = (localOnly = false): NodeJS.ProcessEnv => ({ ...process.env, ...(localOnly ? {} : systemProxy()), PATH })

const LOCAL = ['localhost', '127.0.0.1', '::1']

/** 把 `scutil --proxy` 的输出变成代理环境变量；没开代理就是空的。 */
export function proxyEnv(scutil: string): Record<string, string> {
  const value = (key: string) => new RegExp(`^\\s*${key}\\s*:\\s*(\\S+)\\s*$`, 'm').exec(scutil)?.[1]
  const address = (kind: 'HTTP' | 'HTTPS') => {
    const host = value(`${kind}Proxy`), port = value(`${kind}Port`)
    return value(`${kind}Enable`) === '1' && host && port && /^\d+$/.test(port) ? `http://${host.includes(':') ? `[${host}]` : host}:${port}` : undefined
  }
  const https = address('HTTPS'), http = address('HTTP')
  if (!https && !http) return {}
  // 系统里设的例外：`*.local` 这类写成环境变量认的 `.local`；网段、`<local>` 环境变量不认，略过。本机地址一定不走代理（中台的通道在本机端口上）。
  const listed = [...scutil.matchAll(/^\s*\d+\s*:\s*(\S+)\s*$/gm)].map(match => match[1]!.replace(/^\*\./, '.')).filter(item => /^[\w.:-]+$/.test(item))
  const skip = [...new Set([...LOCAL, ...listed])].join(',')
  return {
    ...(https ? { HTTPS_PROXY: https, https_proxy: https } : {}),
    ...(http ? { HTTP_PROXY: http, http_proxy: http } : {}),
    NO_PROXY: skip, no_proxy: skip,
  }
}

const SET = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
let cached: { at: number; env: Record<string, string> } | undefined
/**
 * 现在的系统代理，读一次用一分钟（你开关代理后最多一分钟跟上）。进程自己已经带了代理变量就听它的；
 * 不是 macOS、读不到，都当没开代理。
 */
export function systemProxy(options: { env?: NodeJS.ProcessEnv; read?: () => string; now?: () => number } = {}): Record<string, string> {
  const env = options.env ?? process.env
  if (SET.some(name => env[name])) return {}
  const now = (options.now ?? Date.now)()
  if (!options.read && cached && now - cached.at < 60_000) return cached.env
  let found: Record<string, string> = {}
  try { found = proxyEnv((options.read ?? (() => execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 3_000 })))()) } catch { /* 读不到就直连 */ }
  if (!options.read) cached = { at: now, env: found }
  return found
}
