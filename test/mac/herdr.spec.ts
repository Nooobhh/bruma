/** herdr 的会话经 hc 命令操作：传给 hc 的参数对不对、它的输出怎么读。`run` 是假的，不起真的 hc。 */
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { SPACE_LABEL, TICKET_LABEL, hcHerdr, spaceOf } from '../../mac/executor/herdr.ts'

/** 假的 hc：`terminals` 是它现在有的终端；记下每次调用的参数。 */
function fakeHc(terminals: { address: string; agent?: string; status?: string; cwd?: string; labels?: Record<string, string>; finished?: boolean }[] = []) {
  const calls: string[][] = []
  const failing = new Set<string>()
  const run = async (command: string, args: string[]) => {
    calls.push([command, ...args])
    const [action, ...rest] = args
    if (failing.has(action!)) throw new Error(`hc ${action} 失败`)
    if (action === 'ls') {
      const all = rest.includes('--all')
      const wanted = rest.flatMap((arg, index) => rest[index - 1] === '--label' ? [arg.split('=')] : [])
      return JSON.stringify({ terminals: terminals.filter(item => (all || !item.finished) && wanted.every(([key, value]) => item.labels?.[key!] === value))
        .map(({ labels: _, finished: __, ...shown }) => shown) })
    }
    // 和真的一样：hc get 里没有 agent（只有 hc ls 列得出）。
    if (action === 'get') { const { agent: _, ...got } = terminals.find(item => item.address === rest.at(-1)) ?? {} as any; return JSON.stringify(got) }
    if (action === 'run') return JSON.stringify({ address: 't9', agent: rest.at(-1), state: 'live' })
    if (action === 'read') return ' ❯ No, exit\n   Yes, I trust this folder\n'
    return '{}'
  }
  return { run, calls, failing }
}

describe('经 hc 操作 herdr 会话', () => {
  it('列会话：编号写成 hc:<地址>；只剩 shell 的不算有 agent 在；还没报状态的状态为空', async () => {
    const { run } = fakeHc([
      { address: 't1', agent: 'claude-code', status: 'idle', cwd: '/p/a' }, { address: 't2', agent: 'codex', status: 'working', cwd: '/p/b' },
      { address: 't3', agent: 'claude', cwd: '/p/c' }, { address: 't4', agent: 'zsh', cwd: '/p/d' }, { address: 't5', agent: 'claude-code', status: 'idle', finished: true },
    ])
    expect([...(await hcHerdr(run).panes()).values()]).toEqual([
      { id: 'hc:t1', agent: 'claude-code', status: 'idle', cwd: '/p/a' }, { id: 'hc:t2', agent: 'codex', status: 'working', cwd: '/p/b' },
      { id: 'hc:t3', agent: 'claude', status: '', cwd: '/p/c' }, { id: 'hc:t4', agent: null, status: '', cwd: '/p/d' },
    ])
    // 要的话连已经结束的终端一起列。
    expect([...(await hcHerdr(run).panes(true)).keys()]).toEqual(['hc:t1', 'hc:t2', 'hc:t3', 'hc:t4', 'hc:t5'])
  })

  it('开会话：agent 在交互式 shell 里起、退出后换成 shell（Alma 休眠后能叫醒），带工作区和工单两个标签，--json 写在要起的程序前面；项目目录还没有工作区时用按目录算的固定编号', async () => {
    const { run, calls } = fakeHc([{ address: 't1', agent: 'codex', cwd: '/elsewhere', labels: { [SPACE_LABEL]: 'spother' } }])
    expect(await hcHerdr(run).open({ cwd: '/work/abcd1234', agent: 'claude', folder: '/p/acme', labels: { [TICKET_LABEL]: 'abcd1234' } })).toBe('hc:t9')
    expect(calls.at(-1)).toEqual(['hc', 'run', '--json', '--bg', '--no-parent', '--keep', '--cwd', '/work/abcd1234',
      '--label', `${SPACE_LABEL}=${spaceOf('/p/acme')}`, '--label', `${TICKET_LABEL}=abcd1234`, '--', 'zsh', '-i', '-c', 'claude; exec zsh -i'])
    expect(spaceOf('/p/acme')).toMatch(/^sp[0-9a-f]{32}$/)
    expect(spaceOf('/p/acme')).toBe(spaceOf('/p/acme'))
    expect(spaceOf('/p/acme')).not.toBe(spaceOf('/p/other'))
  })

  it('开会话：项目目录已经有工作区（Alma 开的、上回开的）就归进去，不另起一个', async () => {
    const { run, calls } = fakeHc([
      { address: 't1', agent: 'zsh', cwd: '/p/acme' },
      { address: 't2', agent: 'codex', cwd: '/p/acme', labels: { [SPACE_LABEL]: 'sp494639cb' } },
      { address: 't3', agent: 'zsh', cwd: '/p/acme' },
    ])
    await hcHerdr(run).open({ cwd: '/work/abcd1234', agent: 'codex', folder: '/p/acme', labels: { [TICKET_LABEL]: 'abcd1234' } })
    expect(calls.at(-1)).toContain(`${SPACE_LABEL}=sp494639cb`)
    expect(calls.at(-1)!.slice(-4)).toEqual(['zsh', '-i', '-c', 'codex; exec zsh -i'])
    // 续接原会话：参数跟在 agent 后面，标签照带。
    await hcHerdr(run).open({ cwd: '/p/acme', agent: 'claude', folder: '/p/acme', labels: { 'bruma.session': 'claude:abc' }, args: ['--resume', 'abc'] })
    expect(calls.at(-1)!.slice(-7)).toEqual(['--label', 'bruma.session=claude:abc', '--', 'zsh', '-i', '-c', 'claude --resume abc; exec zsh -i'])
  })

  it('开会话：参数写进 shell 命令行时照原样传给 agent，不被 shell 拆开、展开或当成别的命令', async () => {
    const { run, calls } = fakeHc()
    const args = ['--resume', "it's \"a\" $HOME `id`; rm -rf ~", '']
    await hcHerdr(run).open({ cwd: '/w', agent: 'claude', folder: '/w', args })
    const line = calls.at(-1)!.at(-1)!
    expect(line.endsWith('; exec zsh -i')).toBe(true)
    // 真的交给 shell 跑一遍：把 claude 换成逐行打印参数的函数，去掉后面换 shell 的那半句。
    const printed = execFileSync('/bin/sh', ['-c', `claude() { for arg in "$@"; do printf '[%s]\\n' "$arg"; done; }; ${line.slice(0, -'; exec zsh -i'.length)}`], { encoding: 'utf8' })
    expect(printed).toBe(args.map(arg => `[${arg}]\n`).join(''))
  })

  it('不认识的 agent 不起：agent 的名字会被当成程序来运行', async () => {
    const { run, calls } = fakeHc()
    await expect(hcHerdr(run).open({ cwd: '/w', agent: 'rm -rf ~', folder: '/w' })).rejects.toThrow('不认识的 agent')
    expect(calls).toEqual([])
  })

  it('读屏、按键、发话都去掉编号前面的 hc:，发话前先看一眼 agent 还在；按工单找会话连结束了的一起找；关会话先结束再移除，哪步失败都不抛', async () => {
    const { run, calls, failing } = fakeHc([
      { address: 't1', agent: 'claude-code', labels: { [TICKET_LABEL]: 'abcd1234' } }, { address: 't2', agent: 'claude', labels: { [TICKET_LABEL]: 'abcd1234' }, finished: true },
      { address: 't3', agent: 'codex', labels: { [TICKET_LABEL]: 'ffff0000' } }, { address: 't4', agent: 'codex' },
    ])
    const herdr = hcHerdr(run)
    expect(await herdr.read('hc:t1')).toContain('Yes, I trust this folder')
    await herdr.keys('hc:t1', ['down', 'enter'])
    await herdr.send('hc:t1', '第一行\n第二行')
    expect(calls).toEqual([['hc', 'read', 't1'], ['hc', 'keys', 't1', 'down', 'enter'], ['hc', 'ls', '--json'], ['hc', 'send', 't1', '第一行\n第二行']])
    expect(await herdr.labelled(TICKET_LABEL, 'abcd1234')).toEqual(['hc:t1', 'hc:t2'])
    expect(calls.at(-1)).toEqual(['hc', 'ls', '--json', '--all', '--label', `${TICKET_LABEL}=abcd1234`])
    failing.add('kill')
    await herdr.close('hc:t2')
    expect(calls.slice(-2)).toEqual([['hc', 'kill', 't2'], ['hc', 'rm', 't2']])
  })

  it('发话前 agent 没了（刚被 Alma 休眠、自己退出了）：不发，免得这段话被 shell 当命令执行', async () => {
    const { run, calls } = fakeHc([{ address: 't1', agent: 'zsh', cwd: '/p' }])
    await expect(hcHerdr(run).send('hc:t1', '跑一下 `bruma ship`')).rejects.toThrow('会话 hc:t1 里没有 agent 了，不往 shell 里打字')
    expect(calls.map(call => call[1])).toEqual(['ls'])
  })
})
