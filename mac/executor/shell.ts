import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { childEnv } from './proxy.ts'

export interface Shell { code: number | null; output: string }
/** 命令输出在内存里最多留这么多字（最后一段）；要完整的传 `logFile`。 */
export const OUTPUT_CHARS = 200_000
export const runShell = (command: string, options: { cwd: string; env?: Record<string, string>; timeoutMs: number; logFile?: string }): Promise<Shell> => new Promise(resolve => {
  // 自成一个进程组：超时时连它起的命令（boxci、ssh）一起结束。
  const child = spawn('/bin/bash', ['-c', command], { cwd: options.cwd, env: { ...childEnv(), ...options.env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const file = options.logFile ? createWriteStream(options.logFile) : undefined
  file?.on('error', () => {})
  let output = ''
  const keep = (text: string) => { output = (output + text).slice(-OUTPUT_CHARS); file?.write(text) }
  child.stdout.on('data', (chunk: Buffer) => keep(chunk.toString())); child.stderr.on('data', (chunk: Buffer) => keep(chunk.toString()))
  const timer = setTimeout(() => {
    keep(`\n超过 ${Math.round(options.timeoutMs / 60_000)} 分钟，已结束`)
    try { process.kill(-child.pid!, 'SIGTERM') } catch { child.kill() }
  }, options.timeoutMs)
  const done = (result: Shell) => { clearTimeout(timer); file ? file.end(() => resolve(result)) : resolve(result) }
  child.on('error', error => { keep(`\n${error.message}`); done({ code: null, output }) })
  child.on('close', code => done({ code, output }))
})
