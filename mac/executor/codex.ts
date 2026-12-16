/**
 * 无头跑 Codex：`codex exec` 起一个子进程，不经 herdr，中途没人回答。
 * 开发的活免审批、无沙箱（它要自己回报中台、在 worktree 里提交）；审查只读，看完就走。
 */
import { spawn as spawnProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface CodexResult {
  /** 退出码；被叫停或超时结束时是 null。 */
  code: number | null
  /** 最后一条回复。 */
  last: string
  /** 输出的最后几行，失败时看。 */
  tail: string
  /** 因为太久没有输出被结束的。 */
  stalled?: boolean
}
export interface CodexRun {
  /** 会话编号，开出来就有；进程没开出会话就结束时失败。 */
  session: Promise<string>
  done: Promise<CodexResult>
  stop(): void
}
export interface CodexJob {
  /** 在哪个目录里做。 */
  directory: string
  prompt: string
  /** 接着这个会话做。 */
  resume?: string | undefined
  /** 审查：只读沙箱，按这个深度想。会话记录留着，出了事能按会话编号翻。 */
  review?: { effort: string } | undefined
  /** 最多跑多久，超了就结束。 */
  timeoutMs?: number | undefined
  /** 连续这么久一条输出都没有就算卡住，结束它。模型接口限流时 codex 不报错、一声不吭地等。 */
  quietMs?: number | undefined
}
export type Codex = (job: CodexJob) => CodexRun

/** 一次 `codex exec` 的参数。模型不传，跟这台机器上 Codex 自己的默认（为什么见 hub/agents.ts）。 */
export function codexArgs(job: CodexJob, output: string): string[] {
  if (job.review) {
    return ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '-c', 'approval_policy="never"',
      '-c', `model_reasoning_effort="${job.review.effort}"`, '-C', job.directory, '-o', output, job.prompt]
  }
  // resume 没有 -C，靠子进程的工作目录。执行点拦截（bruma hooks）没被信任过时 codex 会悄悄跳过，无头的没人去信任，所以跳过信任这一步。
  // codex 只认 AGENTS.md，项目的约定写在 CLAUDE.md：不指给它，工单就照不到项目的规矩。
  const common = ['--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust',
    '-c', 'project_doc_fallback_filenames=["CLAUDE.md"]', '-o', output]
  return job.resume ? ['exec', 'resume', job.resume, ...common, job.prompt] : ['exec', ...common, '-C', job.directory, job.prompt]
}

/** 起真的 codex。`command` 是 codex 程序（按 `env` 里的 PATH 找）；`env` 也是 codex 和它跑的命令看到的环境，给函数就每次起之前现取（代理会变）。 */
export function codexRunner(command = 'codex', given: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv) = process.env): Codex {
  return job => {
    const env = typeof given === 'function' ? given() : given
    const scratch = mkdtempSync(join(tmpdir(), 'bruma-codex-'))
    const output = join(scratch, 'last.txt')
    // stdin 接空：不接的话 codex 会等着从标准输入读更多交代。自成一个进程组，结束时连它起的命令一起结束。
    // 审查的会话不是你的开发会话，不往开发线账本里记。
    const child = spawnProcess(command, codexArgs(job, output), { cwd: job.directory, env: job.review ? { ...env, BRUMA_SYNC: 'off' } : env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    const signal = (name: NodeJS.Signals) => { try { process.kill(-child.pid!, name) } catch { child.kill(name) } }
    let killing: ReturnType<typeof setTimeout> | undefined
    // 先礼后兵：整组发 SIGTERM，几秒后还有没走的（比如刚分出来的子进程躲过了）再整组 SIGKILL。
    const kill = () => { signal('SIGTERM'); killing ??= setTimeout(() => { signal('SIGKILL') }, 2_000) }
    let found: (id: string) => void = () => {}
    let missing: (error: Error) => void = () => {}
    const session = new Promise<string>((resolve, reject) => { found = resolve; missing = reject })
    session.catch(() => {})
    const lines: string[] = []
    let said = ''
    let buffer = ''
    let stalled = false
    let quiet: ReturnType<typeof setTimeout> | undefined
    // 每来一条输出就重新计时。
    const listen = () => { if (job.quietMs) { clearTimeout(quiet); quiet = setTimeout(() => { stalled = true; kill() }, job.quietMs) } }
    listen()
    child.stdout.on('data', (chunk: Buffer) => {
      listen()
      buffer += chunk.toString()
      for (let at = buffer.indexOf('\n'); at !== -1; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1)
        try {
          const event = JSON.parse(line) as { type?: string; thread_id?: string; message?: string; error?: { message?: string }; item?: { type?: string; text?: string; message?: string } }
          if (event.type === 'thread.started' && event.thread_id) found(event.thread_id)
          if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text) said = event.item.text
          // 出错时 codex 把原因打成 JSON 事件（--json 下不走标准错误）：留下来，不然失败了只看得到一句“Reading additional input from stdin...”。
          const failure = event.type === 'error' ? event.message : event.type === 'turn.failed' ? event.error?.message : undefined
          if (failure && !lines.includes(`codex 报错：${failure}`)) lines.push(`codex 报错：${failure}`)
          // 警告（比如“Model metadata for `x` not found”说明模型名不对）是 type 为 error 的条目，不收就只剩一句“Reading additional input”。
          if (event.type === 'item.completed' && event.item?.type === 'error' && event.item.message) lines.push(`codex 提示：${event.item.message}`)
        } catch { lines.push(line) }
      }
    })
    child.stderr.on('data', (chunk: Buffer) => { lines.push(...chunk.toString().split('\n')) })
    const timer = job.timeoutMs ? setTimeout(kill, job.timeoutMs) : undefined
    const done = new Promise<CodexResult>(resolve => {
      let finished = false
      const finish = (code: number | null) => {
        if (finished) return
        finished = true
        if (timer) clearTimeout(timer)
        clearTimeout(quiet)
        if (killing) { clearTimeout(killing); signal('SIGKILL') }
        let last = said
        try { last = readFileSync(output, 'utf8').trim() || said } catch { /* 没写出最后回复 */ }
        rmSync(scratch, { recursive: true, force: true })
        missing(new Error(`codex 没开出会话就结束了：${lines.filter(Boolean).slice(-5).join(' / ').slice(0, 300)}`))
        resolve({ code, last, tail: lines.filter(line => line.trim()).slice(-20).join('\n'), ...(stalled ? { stalled } : {}) })
      }
      child.on('error', error => { lines.push(error.message); finish(null) })
      child.on('close', code => { finish(code) })
      // 叫停后它自己退出了、留下的子进程却还拿着输出管道时，close 要等很久；退出后稍等就收尾。
      child.on('exit', code => { if (killing) setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(code) }, 500) })
    })
    return { session, done, stop: kill }
  }
}
