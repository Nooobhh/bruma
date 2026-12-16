/**
 * herdr 的会话：执行方直接用 herdr-core 的 `hc` 命令开、看、读屏、按键、发话、关，不经 Alma。
 * 会话编号写成 `hc:<终端地址>`，和 Alma 里看到的一致。Alma（和手机）靠终端上的 `herdr.space` 标签认工作区，
 * 不带这个标签的终端它看不到；这个认法是实测出来的，没有文档，所以开完要向 Alma 核对一次（见 mac.ts）。
 */
import { createHash } from 'node:crypto'

/**
 * 一个会话现在的样子。`agent` 为空：agent 退出了，只剩一个 shell。
 * `asleep`：Alma 把它休眠了（只剩 shell，叫醒能接上），`session` 是它的会话编号；只有 `waking` 包过的 herdr 会报（见 sleep.ts）。
 */
export interface Pane { id: string; agent: string | null; status: string; cwd: string; asleep?: true; session?: string }
export interface Herdr {
  /** 活着的会话；`all` 连已经结束的终端（程序都退出了、记录还在，Alma 侧栏里还挂着）一起。 */
  panes(all?: boolean): Promise<Map<string, Pane>>
  /**
   * 开一个会话，返回编号。`folder` 决定它归到哪个工作区（项目目录）；`labels` 是另外记在会话上的标签；
   * `args` 是跟在 agent 后面的参数（续接原会话时用），不写就是开一个空的。
   */
  open(options: { cwd: string; agent: string; folder: string; labels?: Record<string, string>; args?: string[] }): Promise<string>
  /** 屏幕上现在的文字。 */
  read(pane: string): Promise<string>
  keys(pane: string, keys: string[]): Promise<void>
  /** 把一段话贴进去并回车。 */
  send(pane: string, text: string): Promise<void>
  /** 在哪个终端里起的（`hc run` 记下的父终端）；没有返回 undefined，问不到（herdr 没回应、终端没了）抛错。 */
  parent(pane: string): Promise<string | undefined>
  /** 带着这个标签的会话，连 agent 已经退出的一起。 */
  labelled(key: string, value: string): Promise<string[]>
  close(pane: string): Promise<void>
  /** 叫醒 Alma 休眠了的会话，没睡着就什么都不做；只有 `waking` 包过的有。 */
  wake?(pane: string): Promise<void>
}

/** Alma 按这个标签把终端归到工作区。 */
export const SPACE_LABEL = 'herdr.space'
/** 中台派的会话带这个标签：工单结束后据此收掉，也据此拦住 Alma 来跟进。 */
export const TICKET_LABEL = 'bruma.ticket'
/** 续接出来的会话带这个标签，值是 `agent:会话编号`：同一个会话不重复续。 */
export const SESSION_LABEL = 'bruma.session'
/** 打回后找不到原会话、新开来修的会话带这个标签，值是 `仓库#PR 编号`：同一个 PR 再打回时接着用它。 */
export const RETURN_LABEL = 'bruma.return'
/** 一个目录还没有工作区时给它算一个固定的编号：同一个项目每次都归到同一个工作区。 */
export const spaceOf = (folder: string): string => `sp${createHash('md5').update(folder).digest('hex')}`
const address = (pane: string): string => pane.replace(/^hc:/, '')

interface Terminal { address: string; agent?: string | null; status?: string | null; cwd?: string }

/** hc 认得出的 agent；别的（比如 agent 没了只剩 shell）不算有 agent 在。Claude Code 刚起来时报 claude，过了信任确认报 claude-code。 */
const AGENTS = ['claude', 'claude-code', 'codex']
/** 写进 shell 命令行的一个词：不是只有安全字符的就用单引号包起来。 */
const quote = (word: string): string => /^[\w./:=@-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`

/** 真的 herdr：`run` 跑一条命令、返回标准输出。 */
export function hcHerdr(run: (command: string, args: string[]) => Promise<string>): Herdr {
  // --json 放在最前面：`run` 后面跟的是要起的程序，写在后面会被当成那个程序的参数。
  const json = async (command: string, ...args: string[]) => JSON.parse(await run('hc', [command, '--json', ...args])) as any
  const list = async (...filter: string[]): Promise<Terminal[]> => (await json('ls', ...filter)).terminals ?? []
  const id = (terminal: Terminal) => `hc:${terminal.address}`
  return {
    panes: async (all = false) => new Map((await list(...all ? ['--all'] : [])).map(terminal => [id(terminal),
      { id: id(terminal), agent: AGENTS.includes(terminal.agent ?? '') ? terminal.agent! : null, status: terminal.status ?? '', cwd: terminal.cwd ?? '' }])),
    async open({ cwd, agent, folder, labels = {}, args = [] }) {
      if (!AGENTS.includes(agent)) throw new Error(`不认识的 agent：${agent}`)
      // 这个目录已经有工作区（Alma 开的、上回开的）就归进去，免得同一个项目在手机上出现两个工作区。
      let space: string | undefined
      for (const terminal of (await list()).filter(item => item.cwd === folder)) {
        space = (await json('get', terminal.address)).labels?.[SPACE_LABEL]
        if (space) break
      }
      // agent 在交互式 shell 里起、退出后换成 shell，和 Alma、herdr 应用开的一样：Alma 休眠闲着的会话只杀 agent，窗口留着、
      // 记下会话编号，叫醒时在原窗口续上。直接起的话 agent 一退终端就结束，Alma 不留叫醒记录，只能另开、丢上下文（claude、codex 都实测过）。
      // 代价：codex 停在信任确认上时还没向 hc 报状态，hc 按终端的程序认成 shell（等就绪时只看屏幕，见 mac.ts 的 settleIn）。
      const command = ['zsh', '-i', '-c', `${[agent, ...args].map(quote).join(' ')}; exec zsh -i`]
      const made = await json('run', '--bg', '--no-parent', '--keep', '--cwd', cwd, '--label', `${SPACE_LABEL}=${space ?? spaceOf(folder)}`,
        ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]), '--', ...command)
      return `hc:${made.address}`
    },
    read: pane => run('hc', ['read', address(pane)]),
    keys: async (pane, keys) => { await run('hc', ['keys', address(pane), ...keys]) },
    send: async (pane, text) => {
      // 查过还在到发出去之间，Alma 可能刚把它休眠（杀掉 agent、只剩 shell）：发前再看一眼，没有 agent 就不发，免得这段话被 shell 当命令执行。
      // 要从 `hc ls` 看：`hc get` 里没有 agent 这一项。
      const terminal = (await list()).find(item => item.address === address(pane))
      if (!AGENTS.includes(terminal?.agent ?? '')) throw new Error(`会话 ${pane} 里没有 agent 了，不往 shell 里打字`)
      await run('hc', ['send', address(pane), text])
    },
    parent: async pane => {
      const parent = (await json('get', address(pane))).parent
      return typeof parent === 'string' && parent ? `hc:${parent}` : undefined
    },
    // 连结束了的一起：agent 自己退出后终端算结束，平常列不出来，但还占着一条记录。
    labelled: async (key, value) => (await list('--all', '--label', `${key}=${value}`)).map(id),
    async close(pane) {
      await run('hc', ['kill', address(pane)]).catch(() => {})
      await run('hc', ['rm', address(pane)]).catch(() => {})
    },
  }
}
