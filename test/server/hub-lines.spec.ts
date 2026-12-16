/** 开发线账本：hook 报上来的记录怎么记成会话、怎么归成开发线；重复报、乱序报、关掉进程再打开都不乱。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { KEEP_TURNS, Lines, MemoryLineStore, clock, parseEvent } from '../../server/hub/lines.ts'
import { SqliteStore } from '../../server/hub/sqlite.ts'

let count = 0
const event = (kind: string, at: string, extra: Record<string, unknown> = {}) => ({ id: `e${count += 1}`, kind, at: `2026-11-17T${at}.000Z`, host: 'mac', agent: 'claude',
  session: 's1', project: 'acme', cwd: '/p/acme', branch: 'feat/billing', ...extra })
const fresh = () => new Lines(new MemoryLineStore(), () => '2026-11-17T09:00:00.000Z')

describe('开发线账本', () => {
  it('一轮：你说话时算在做，它回完算停着；会话结束后再续上又活过来', () => {
    const lines = fresh()
    expect(lines.apply([event('start', '01:00:00'), event('prompt', '01:00:05', { text: '加个计费接口' })])).toEqual({ accepted: 2, rejected: 0 })
    expect(lines.lines()).toMatchObject([{ project: 'acme', branch: 'feat/billing', host: 'mac', state: 'working', lastAt: '2026-11-17T01:00:05.000Z' }])
    lines.apply([event('stop', '01:03:00', { text: '加好了，测试过了' })])
    const [line] = lines.lines()
    expect(line).toMatchObject({ state: 'idle', sessions: [{ id: 'claude:s1', session: 's1', turnCount: 1, startedAt: '2026-11-17T01:00:00.000Z',
      turns: [{ at: '2026-11-17T01:00:05.000Z', prompt: '加个计费接口', reply: '加好了，测试过了', repliedAt: '2026-11-17T01:03:00.000Z' }] }] })
    lines.apply([event('end', '01:10:00')])
    expect(lines.lines()[0]!.state).toBe('ended')
    lines.apply([event('start', '03:00:00'), event('prompt', '03:00:01', { text: '接着做' })])
    expect(lines.lines()[0]).toMatchObject({ state: 'working', sessions: [{ turnCount: 2 }] })
    expect(lines.received()).toEqual({ mac: '2026-11-17T09:00:00.000Z' })
  })

  it('同一条重复报不记两次；补发时晚到的旧记录只补内容，不把状态和分支改回去', () => {
    const lines = fresh()
    const prompt = event('prompt', '02:00:00', { text: '第二轮' })
    const stop = event('stop', '02:05:00', { text: '第二轮做完', branch: 'feat/next' })
    lines.apply([prompt, stop, prompt, stop])
    lines.apply([event('prompt', '01:00:00', { text: '第一轮' }), event('stop', '01:01:00', { text: '第一轮做完' })])
    const [line] = lines.lines()
    expect(line).toMatchObject({ branch: 'feat/next', state: 'idle', lastAt: '2026-11-17T02:05:00.000Z' })
    expect(line!.sessions[0]).toMatchObject({ turnCount: 2, startedAt: '2026-11-17T01:00:00.000Z',
      turns: [{ prompt: '第一轮', reply: '第一轮做完' }, { prompt: '第二轮', reply: '第二轮做完' }] })
  })

  it('没先说话就回完的一轮（比如中途才装上 hook）单独记；每个会话只留最近若干轮，总轮数照记', () => {
    const lines = fresh()
    lines.apply([event('stop', '01:00:00', { text: '只有回复' })])
    expect(lines.lines()[0]!.sessions[0]!.turns).toEqual([{ at: '2026-11-17T01:00:00.000Z', repliedAt: '2026-11-17T01:00:00.000Z', reply: '只有回复' }])
    const minute = (index: number) => `02:${String(index).padStart(2, '0')}:00`
    lines.apply(Array.from({ length: KEEP_TURNS + 5 }, (_, index) => event('prompt', minute(index), { text: `第 ${index} 句` })))
    const session = lines.lines()[0]!.sessions[0]!
    expect(session.turnCount).toBe(KEEP_TURNS + 6)
    expect(session.turns).toHaveLength(KEEP_TURNS)
    expect(session.turns.at(-1)!.prompt).toBe(`第 ${KEEP_TURNS + 4} 句`)
  })

  it('按项目加分支归成开发线：线上有一个会话在做就算在做；最近有动静的在前；可以只看某个时间之后的', () => {
    const lines = fresh()
    lines.apply([
      event('stop', '01:00:00', { session: 'a', text: '做完了' }),
      event('prompt', '02:00:00', { session: 'b', agent: 'codex', text: '另开一个会话接着做' }),
      event('stop', '03:00:00', { session: 'c', branch: 'main', text: '顺手改个字' }),
      event('stop', '04:00:00', { session: 'd', project: 'notes/diary', branch: 'feat/x', cwd: '/p/notes/diary' }),
    ])
    expect(lines.lines().map(line => [line.project, line.branch, line.state, line.sessions.map(session => session.id)])).toEqual([
      ['notes/diary', 'feat/x', 'idle', ['claude:d']],
      ['acme', 'main', 'idle', ['claude:c']],
      ['acme', 'feat/billing', 'working', ['codex:b', 'claude:a']],
    ])
    expect(lines.lines('2026-11-17T02:30:00.000Z').map(line => line.branch)).toEqual(['feat/x', 'main'])
    expect(lines.find('acme')).toBe('acme')
    expect(lines.find('diary')).toBe('notes/diary')
    expect(lines.find('nowhere')).toBeUndefined()
    expect(lines.project('acme').lines.map(line => line.branch)).toEqual(['main', 'feat/billing'])
  })

  it('记忆和当前主线是整份快照：新的盖掉旧的，少了的文件就是删了；晚到的旧快照不盖新的', () => {
    const lines = fresh()
    lines.apply([event('stop', '01:00:00', { memory: { 'MEMORY.md': '- a\n- b', 'a.md': 'A', 'b.md': 'B' }, roadmap: '0.3.0 — 计费' })])
    lines.apply([event('stop', '02:00:00', { memory: { 'MEMORY.md': '- a', 'a.md': 'A2' } })])
    lines.apply([event('stop', '01:30:00', { memory: { 'old.md': '旧的' }, roadmap: '' })])
    expect(lines.project('acme').notes).toEqual([{ id: 'mac:acme', host: 'mac', project: 'acme',
      memory: { 'MEMORY.md': '- a', 'a.md': 'A2' }, memoryAt: '2026-11-17T02:00:00.000Z', roadmap: '', roadmapAt: '2026-11-17T01:30:00.000Z',
      changes: [{ at: '2026-11-17T02:00:00.000Z', added: [], changed: ['MEMORY.md', 'a.md'], removed: ['b.md'] }] }])
  })

  it('缺东西或格式不对的记录不收，不连累同一批里好的；过长的话截掉，过大的记忆不要', () => {
    const lines = fresh()
    expect(lines.apply([event('stop', '01:00:00'), { kind: 'stop' }, event('nope', '01:00:00'), event('stop', '01:00:00', { at: '不是时间' }), null, 'x'])).toEqual({ accepted: 1, rejected: 5 })
    expect(parseEvent(event('stop', '01:00:00', { text: 'x'.repeat(9000) }))!.text).toHaveLength(8000)
    expect(parseEvent(event('stop', '01:00:00', { memory: { 'a.md': 'x'.repeat(3 * 1024 * 1024) } }))!.memory).toBeUndefined()
    expect(parseEvent(event('stop', '01:00:00', { memory: { 'a.md': 1 } }))!.memory).toBeUndefined()
    expect(parseEvent(event('stop', '01:00:00', { branch: undefined }))!.branch).toBe('')
  })
})

describe('增量汇总', () => {
  /** 一个能拨的钟：汇总拉到“现在”，下次从这里往后看。 */
  function timed() {
    let now = '2026-11-17T04:00:00.000Z'
    return { lines: new Lines(new MemoryLineStore(), () => now), at: (time: string) => { now = `2026-11-17T${time}.000Z` } }
  }

  it('第一次拉给最近一天的；之后每次只给上次拉取之后有动静的线，时间写成北京时间', () => {
    const { lines, at } = timed()
    lines.apply([
      event('prompt', '01:00:00', { text: '加个计费接口\n要按分组算' }), event('stop', '01:05:00', { text: '加好了，测试过了' }),
      event('stop', '02:00:00', { session: 'b', project: 'notes/diary', branch: '', cwd: '/p/notes/diary' }),
      { ...event('stop', '00:00:00', { session: 'old', project: 'my-site', branch: 'main' }), at: '2026-11-15T00:00:00.000Z' },
    ])
    const first = lines.digest('alma')
    expect(first).toMatchObject({ since: '2026-11-16T04:00:00.000Z', until: '2026-11-17T04:00:00.000Z' })
    expect(first.text).toBe([
      '开发进度汇总（11-16 12:00 之后的变化；数据截至：mac 11-17 12:00）', '',
      '- notes/diary · （不在分支上）：停着（claude，11-17 10:00）',
      '- acme · feat/billing：停着（claude，11-17 09:05）。你：「加个计费接口 要按分组算」 它：「加好了，测试过了」',
      '', '细节用 bruma line <项目> 查。',
    ].join('\n'))
    at('08:00:00')
    expect(lines.digest('alma').text).toBe('开发进度汇总：11-17 12:00 之后没有新的开发动静。数据截至：mac 11-17 12:00')
    lines.apply([event('prompt', '09:00:00', { text: '再加个导出' })])
    at('10:00:00')
    const third = lines.digest('alma').text
    expect(third).toContain('- acme · feat/billing：在做（claude，11-17 17:00）。你：「再加个导出」')
    expect(third).not.toContain('notes/diary')
    expect(clock('2026-11-17T16:30:00.000Z')).toBe('11-18 00:30')
  })

  it('只看不记：--peek 不挪位置；各拉各的，位置互不影响', () => {
    const { lines, at } = timed()
    lines.apply([event('stop', '03:00:00', { text: '做完了' })])
    expect(lines.digest('alma', true).text).toContain('acme')
    expect(lines.digest('alma', true).text).toContain('acme')
    expect(lines.digest('alma').text).toContain('acme')
    at('05:00:00')
    expect(lines.digest('alma').text).toContain('没有新的开发动静')
    expect(lines.digest('someone-else').text).toContain('acme')
  })

  it('当前主线和记忆变了才提：记忆说的是哪几条（用索引里那一行），删掉的说删了；刚开始同步的第一份快照不算变化', () => {
    const { lines, at } = timed()
    const index = (rows: string[]) => ['# 记忆', ...rows].join('\n')
    lines.apply([event('stop', '01:00:00', { roadmap: '0.3.0 — 计费\n\n- [ ] 接口', memory: { 'MEMORY.md': index(['- [交付](delivery.md) — 合进 main 就发布']), 'delivery.md': 'A', 'old.md': 'O' } })])
    const first = lines.digest('alma').text
    expect(first).toContain('当前主线有变化：\n- acme：0.3.0 — 计费')
    expect(first).not.toContain('项目记忆有变化')
    at('06:00:00')
    lines.apply([event('stop', '05:00:00', { memory: { 'MEMORY.md': index(['- [交付](delivery.md) — 合进 main 就发布', '- [机器](machines.md) — 三台服务器的规格']), 'delivery.md': 'A2', 'machines.md': 'M', 'loose.md': 'L' } })])
    const second = lines.digest('alma').text
    expect(second).toContain(['项目记忆有变化（内容用 bruma line <项目> --json 查）：',
      '- acme：[机器](machines.md) — 三台服务器的规格', '- acme：loose.md', '- acme：[交付](delivery.md) — 合进 main 就发布', '- acme：删除了 old.md'].join('\n'))
    expect(second).not.toContain('当前主线有变化')
    at('07:00:00')
    expect(lines.digest('alma').text).toContain('没有新的开发动静')
  })

  it('有动静的线太多时只列前若干条，说明还有多少', () => {
    const { lines } = timed()
    lines.apply(Array.from({ length: 15 }, (_, index) => event('stop', `03:${String(index).padStart(2, '0')}:00`, { session: `s${index}`, branch: `feat/${index}` })))
    const text = lines.digest('alma').text
    expect(text.split('\n').filter(row => row.startsWith('- acme'))).toHaveLength(12)
    expect(text).toContain('- 还有 3 条开发线有动静，用 bruma lines 看全部')
  })
})

describe('开发线存盘', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

  it('关掉进程再打开：会话、记忆、各机器最后报上来的时间都在；按时间取只读得到那之后的', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bruma-lines-'))
    dirs.push(dir)
    let store = new SqliteStore(join(dir, 'hub.db'))
    new Lines(store.lines, () => '2026-11-17T09:00:00.000Z').apply([
      event('prompt', '01:00:00', { text: '加个接口' }), event('stop', '01:05:00', { text: '加好了', memory: { 'MEMORY.md': '- a' }, roadmap: '0.3.0' }),
      event('stop', '05:00:00', { session: 'later', branch: 'main' }),
    ])
    store.close()
    store = new SqliteStore(join(dir, 'hub.db'))
    const lines = new Lines(store.lines, () => '2026-11-17T09:30:00.000Z')
    expect(lines.lines().map(line => [line.branch, line.sessions[0]!.turns.length])).toEqual([['main', 1], ['feat/billing', 1]])
    expect(lines.lines('2026-11-17T02:00:00.000Z').map(line => line.branch)).toEqual(['main'])
    expect(lines.project('acme').notes[0]).toMatchObject({ memory: { 'MEMORY.md': '- a' }, roadmap: '0.3.0' })
    expect(lines.received()).toEqual({ mac: '2026-11-17T09:00:00.000Z' })
    // 拉汇总的位置也存盘：重启后不会把拉过的再给一遍。
    expect(lines.digest('alma').text).toContain('feat/billing')
    store.close()
    store = new SqliteStore(join(dir, 'hub.db'))
    expect(new Lines(store.lines, () => '2026-11-17T10:00:00.000Z').digest('alma').text).toContain('没有新的开发动静')
    // 同一个会话再报：是改写，不是多出一条。
    const reopened = new Lines(store.lines)
    reopened.apply([event('prompt', '06:00:00', { text: '再来一轮' })])
    expect(reopened.lines().map(line => [line.branch, line.state, line.sessions.length])).toEqual([['feat/billing', 'working', 1], ['main', 'idle', 1]])
    store.close()
  })
})
