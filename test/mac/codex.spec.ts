/** 无头跑 codex：用一个假的 codex 脚本当真进程起，看参数、会话编号、最后回复、退出码、超时、太久没输出。 */
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { codexArgs, codexRunner } from '../../mac/executor/codex.ts'

/** 假 codex：把参数和工作目录记下来，照 `--json` 的样子打出会话和回复，把最后回复写进 -o 指的文件。 */
function fakeCodex(behaviour: 'ok' | 'fail' | 'hang' | 'nosession' | 'denied' | 'slow') {
  const folder = mkdtempSync(join(tmpdir(), 'bruma-fake-codex-'))
  const log = join(folder, 'args.txt')
  const script = join(folder, 'codex')
  writeFileSync(script, `#!/bin/bash
printf '%s\\n' "$PWD" "$@" > "${log}"
out=""; prev=""; for arg in "$@"; do [ "$prev" = "-o" ] && out="$arg"; prev="$arg"; done
${behaviour === 'nosession' ? 'echo "auth failed" >&2; exit 2' : `echo '{"type":"thread.started","thread_id":"t-123"}'`}
${behaviour === 'hang' ? 'sleep 30' : ''}
${behaviour === 'slow' ? `for i in 1 2 3 4 5 6; do echo '{"type":"item.completed","item":{"type":"reasoning","text":"想"}}'; sleep 0.5; done` : ''}
echo '{"type":"item.completed","item":{"type":"agent_message","text":"做完了"}}'
echo "一行不是 JSON 的输出"
${behaviour === 'denied' ? `echo "Reading additional input from stdin..." >&2
echo '{"type":"item.completed","item":{"id":"item_2","type":"error","message":"Model metadata for gpt-x not found"}}'
echo '{"type":"error","message":"unexpected status 401 Unauthorized: Invalid API key"}'
sleep 0.2; echo "标准错误插在两条报错中间" >&2; sleep 0.2
echo '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Invalid API key"}}'
exit 1` : ''}
${behaviour === 'fail' ? 'echo "stream disconnected" >&2; exit 3' : 'echo "最后回复" > "$out"'}
`)
  chmodSync(script, 0o755)
  return { script, args: () => readFileSync(log, 'utf8').trim().split('\n') }
}

describe('无头跑 codex', () => {
  it('开发的活：免审批无沙箱、执行点拦截不用信任也生效、在指定目录、不指定模型；拿到会话编号和 -o 写下的最后回复', async () => {
    const fake = fakeCodex('ok')
    const directory = mkdtempSync(join(tmpdir(), 'bruma-work-'))
    const run = codexRunner(fake.script)({ directory, prompt: '加个 /ping' })
    expect(await run.session).toBe('t-123')
    expect(await run.done).toMatchObject({ code: 0, last: '最后回复' })
    const [cwd, ...args] = fake.args()
    expect(cwd).toContain('bruma-work-')
    expect(args.slice(0, 5)).toEqual(['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust'])
    expect(args).not.toContain('-m')
    expect(args.slice(-3)).toEqual(['-C', directory, '加个 /ping'])
  })

  it('失败时带回退出码和最后几行输出；没开出会话就结束时，等会话的那边会知道', async () => {
    const failed = codexRunner(fakeCodex('fail').script)({ directory: tmpdir(), prompt: 'x' })
    expect(await failed.done).toMatchObject({ code: 3, last: '做完了', tail: expect.stringContaining('stream disconnected') })

    // 出错的原因 codex 打成 JSON 事件（不在标准错误里）：带回来，同一句不重复。
    const denied = await codexRunner(fakeCodex('denied').script)({ directory: tmpdir(), prompt: 'x' }).done
    expect(denied.code).toBe(1)
    expect(denied.tail.split('\n').filter(line => line.includes('401'))).toEqual(['codex 报错：unexpected status 401 Unauthorized: Invalid API key'])
    // 警告是 type 为 error 的条目（模型名不对时那句就是），也带回来。
    expect(denied.tail).toContain('codex 提示：Model metadata for gpt-x not found')

    const broken = codexRunner(fakeCodex('nosession').script)({ directory: tmpdir(), prompt: 'x' })
    await expect(broken.session).rejects.toThrow('auth failed')
    expect((await broken.done).code).toBe(2)
  })

  // 新建的脚本第一次运行时 macOS 要先扫一遍，可能要几百毫秒，所以超时给得宽一些。
  it('超时或叫停就结束进程（连它起的子进程一起）', async () => {
    const { script } = fakeCodex('hang')
    const run = codexRunner(script)({ directory: tmpdir(), prompt: 'x', timeoutMs: 3_000 })
    expect(await run.session).toBe('t-123')
    expect((await run.done).code).toBeNull()
    const stopped = codexRunner(script)({ directory: tmpdir(), prompt: 'x' })
    await stopped.session
    stopped.stop()
    expect((await stopped.done).code).toBeNull()
  }, 20_000)

  it('连续一段时间一条输出都没有就算卡住、结束它，从最后一条输出算起；一直有输出的不动它', async () => {
    const stuck = codexRunner(fakeCodex('hang').script)({ directory: tmpdir(), prompt: 'x', quietMs: 2_000 })
    // 限流时开头的几条照常到，之后才没声：从这里算，到点就结束，不多等一整段。
    expect(await stuck.session).toBe('t-123')
    const heard = Date.now()
    expect(await stuck.done).toMatchObject({ code: null, stalled: true })
    expect(Date.now() - heard).toBeLessThan(3_000)
    const busy = await codexRunner(fakeCodex('slow').script)({ directory: tmpdir(), prompt: 'x', quietMs: 2_000 }).done
    expect(busy.code).toBe(0)
    expect(busy.stalled).toBeUndefined()
  }, 20_000)

  it('按传进来的 PATH 找 codex，codex 也拿到这个环境（launchd 起的执行方 PATH 很短）', async () => {
    const fake = fakeCodex('ok')
    const run = codexRunner('codex', { PATH: `${join(fake.script, '..')}:/usr/bin:/bin` })({ directory: tmpdir(), prompt: 'x' })
    expect(await run.session).toBe('t-123')
    expect((await run.done).code).toBe(0)
  })

  it('续跑用 exec resume 接原会话；审查只读、留会话记录（卡住时能按编号翻）、按深度想、不指定模型', () => {
    expect(codexArgs({ directory: '/w', prompt: '回答：给', resume: 't-123' }, '/o')).toEqual(
      ['exec', 'resume', 't-123', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust',
        '-c', 'project_doc_fallback_filenames=["CLAUDE.md"]', '-o', '/o', '回答：给'])
    const review = codexArgs({ directory: '/r', prompt: '审查', review: { effort: 'xhigh' } }, '/o')
    expect(review).toContain('read-only')
    expect(review).not.toContain('--ephemeral')
    expect(review).not.toContain('-m')
    expect(review).toContain('model_reasoning_effort="xhigh"')
    expect(review).not.toContain('--dangerously-bypass-approvals-and-sandbox')
  })

  it('工单让 codex 读项目的 CLAUDE.md（codex 默认只认 AGENTS.md）', () => {
    expect(codexArgs({ directory: '/w', prompt: '做' }, '/o').join(' ')).toContain('-c project_doc_fallback_filenames=["CLAUDE.md"]')
  })
})
