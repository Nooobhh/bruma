/** 盯 Alma 的升级：接口检查认得什么、认不得什么，什么时候查、查完怎么记；源码里调的 Alma 接口都要有检查。Alma 是假的。 */
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AUDIT_MS, WRITES, almaProbes, almaWatch, auditRequest, type Probe } from '../../mac/executor/alma-watch.ts'

/** 假的 Alma：`world` 里是各路径回的东西，`leads` 是统筹的登记文件，测试改坏其中一项看检查认不认得出来。 */
function fakeAlma() {
  const leads: any = { version: 2, leads: { 'herdr:hc:t7n': { ref: 'herdr:hc:t7n', active: true, children: [
    { ref: 'herdr:hc:t7p', label: '卡A', archived: false, createdAt: 1, number: 1 }, { ref: 'herdr:hc:t7q', computer: 'Home PC', archived: true, createdAt: 2, number: 2 }] } } }
  const world: Record<string, unknown> = {
    '/api/herdr/workspaces': { workspaces: [{ chats: [{ pane_id: 'hc:t1' }] }, { chats: [] }] },
    '/api/herdr/sleeping': { panes: [] },
    '/api/cron/jobs': [{ id: 'j1', name: 'bruma 中台 · 已上线 · 1234abcd' }],
    '/api/cron/jobs/j1/runs': [],
    '/api/personal': { settings: { threadId: 'main-1' } },
    '/api/threads': [{ id: 'th0', workspaceId: null }, { id: 'th1', workspaceId: 'w1' }],
    '/api/threads?ids=th1': [{ id: 'th1', workspaceId: 'w1' }],
    '/api/workspaces/w1': { id: 'w1', path: '/Users/me/Project/acme' },
  }
  const send = (async (url: string | URL | Request) => {
    // 带查询串的先按整个地址找（按编号取线程），找不到再只看路径（列表的 limit 不管）。
    const { pathname, search } = new URL(String(url))
    const path = Object.hasOwn(world, pathname + search) ? pathname + search : pathname
    return Object.hasOwn(world, path) ? Response.json(world[path]) : Response.json({ error: 'Route not found' }, { status: 404 })
  }) as typeof fetch
  const file = join(mkdtempSync(join(tmpdir(), 'bruma-leads-')), 'leads.json')
  const probes = () => { writeFileSync(file, JSON.stringify(leads)); return almaProbes('http://alma', send, file) }
  return { world, leads, send, probes }
}
const failing = async (probes: Probe[]) => {
  const failed: string[] = []
  for (const probe of probes) await probe.check().catch(() => { failed.push(probe.name) })
  return failed
}

describe('Alma 接口检查', () => {
  it('都认得时全过；改坏哪一处，就是查那一处的检查不过', async () => {
    const breaks: [string, (world: Record<string, any>, leads: any) => void][] = [
      ['统筹的登记', (_, leads) => { leads.version = 3 }],
      ['统筹的登记', (_, leads) => { leads.leads['herdr:hc:t7n'].mode = 'on'; delete leads.leads['herdr:hc:t7n'].active }],
      ['统筹的登记', (_, leads) => { leads.leads['herdr:hc:t7n'].threads = leads.leads['herdr:hc:t7n'].children; delete leads.leads['herdr:hc:t7n'].children }],
      ['统筹的登记', (_, leads) => { leads.leads['herdr:hc:t7n'].children[0].archived = 'yes' }],
      ['统筹的登记', (_, leads) => { leads.leads['herdr:hc:t7n'].children[1].createdAt = '2026-12-07' }],
      ['herdr 会话列表', world => { world['/api/herdr/workspaces'] = { workspaces: [{ panes: [{ pane_id: 'hc:t1' }] }] } }],
      ['会话休眠', world => { world['/api/herdr/sleeping'] = { sleeping: [] } }],
      ['通知用的定时任务和主对话', world => { world['/api/cron/jobs'] = { jobs: [] } }],
      ['通知用的定时任务和主对话', world => { delete world['/api/cron/jobs/j1/runs'] }],
      ['通知用的定时任务和主对话', world => { world['/api/personal'] = { settings: { thread: 'main-1' } } }],
      ['线程所在的项目目录', world => { world['/api/threads'] = [{ id: 'th1', workspace: 'w1' }] }],
      ['线程所在的项目目录', world => { world['/api/threads?ids=th1'] = { id: 'th1', workspaceId: 'w1' } }],
      ['线程所在的项目目录', world => { world['/api/workspaces/w1'] = { id: 'w1', folder: '/Users/me/Project/acme' } }],
    ]
    expect(await failing(fakeAlma().probes())).toEqual([])
    for (const [name, breakIt] of breaks) {
      const alma = fakeAlma()
      breakIt(alma.world, alma.leads)
      expect(await failing(alma.probes())).toEqual([name])
    }
    // 还没用过统筹、没有登记文件的不算认不得。
    expect(await failing(almaProbes('http://alma', fakeAlma().send, join(tmpdir(), 'bruma-no-such-dir', 'leads.json')))).toEqual([])
  })

  it('源码里调的每个 Alma 接口，要么有检查，要么写进 WRITES 说明为什么不查', () => {
    const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
      const path = join(dir, name)
      return statSync(path).isDirectory() ? files(path) : /\.(ts|mjs|js)$/.test(name) && !name.endsWith('.d.mts') ? [path] : []
    })
    const covered = new Set([...almaProbes('http://alma').flatMap(probe => probe.paths), ...Object.keys(WRITES)])
    // 检查自己用来找东西的路径（线程列表、/api/health）不算：查的就是别处调的。
    const used = new Set(['server', 'mac', 'shared', 'bin'].flatMap(files).filter(file => !file.endsWith('alma-watch.ts'))
      .flatMap(file => readFileSync(file, 'utf8').match(/\/api\/[\w/-]*/g) ?? []))
    expect(used.size).toBeGreaterThan(5)
    expect([...used].filter(path => !covered.has(path))).toEqual([])
  })
})

describe('Alma 换了版本才查', () => {
  function watch(file = join(mkdtempSync(join(tmpdir(), 'bruma-alma-')), 'alma.json')) {
    const state = { version: '0.4.1399', alive: true, broken: [] as string[], unreadable: false, checks: 0 }
    const logs: string[] = []
    const probes: Probe[] = ['统筹的登记', '会话休眠'].map(name => ({ name, paths: [], check: async () => { state.checks++; if (state.broken.includes(name)) throw new Error(`${name}读不懂`) } }))
    const watcher = almaWatch({ file, probes, log: line => { logs.push(line) }, alive: async () => state.alive,
      version: async () => { if (state.unreadable) throw new Error('没有 Info.plist'); return state.version } })
    return { file, state, logs, watcher }
  }

  it('头一回、换了版本时查；同一个版本查过就不再查；记下的版本换个执行方也认', async () => {
    const { file, state, watcher } = watch()
    const first = await watcher.tick()
    expect(first).toEqual({ version: '0.4.1399', failures: [] })
    watcher.remember(first!)
    expect(await watcher.tick()).toBeUndefined()
    expect(state.checks).toBe(2)
    // 执行方换代码、重起后是新的执行方：读同一个文件，同一个版本不再查。
    const again = watch(file)
    expect(await again.watcher.tick()).toBeUndefined()
    expect(again.state.checks).toBe(0)
    again.state.version = '0.4.1438'
    expect(await again.watcher.tick()).toEqual({ version: '0.4.1438', previous: '0.4.1399', failures: [] })
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe('0.4.1399')
  })

  it('Alma 没开、读不到版本：不查、不算查过，下一分钟再看；读不到版本只记一次', async () => {
    const { state, logs, watcher } = watch()
    state.alive = false
    expect(await watcher.tick()).toBeUndefined()
    state.alive = true; state.unreadable = true
    expect(await watcher.tick()).toBeUndefined()
    expect(await watcher.tick()).toBeUndefined()
    expect(state.checks).toBe(0)
    expect(logs).toEqual(['看不了 Alma 的版本，先不查它的接口：没有 Info.plist'])
    state.unreadable = false
    expect(await watcher.tick()).toEqual({ version: '0.4.1399', failures: [] })
  })

  it('认不得的要连着两次才报（刚启动的 Alma 一时答不上）；第二次好了就当没事', async () => {
    const { state, logs, watcher } = watch()
    state.broken = ['会话休眠']
    expect(await watcher.tick()).toBeUndefined()
    expect(logs).toEqual(['Alma 0.4.1399 有 1 个接口这次没认出来，下一分钟再查一遍：会话休眠'])
    expect(await watcher.tick()).toEqual({ version: '0.4.1399', failures: [{ name: '会话休眠', why: '会话休眠读不懂' }] })

    const flaky = watch()
    flaky.state.broken = ['统筹的登记']
    expect(await flaky.watcher.tick()).toBeUndefined()
    flaky.state.broken = []
    expect(await flaky.watcher.tick()).toEqual({ version: '0.4.1399', failures: [] })
  })
})

describe('第二档：Alma 换过版本、满 7 天才审一次', () => {
  const day = 24 * 3600_000, start = Date.parse('2026-12-01T00:00:00Z')
  function watch() {
    const file = join(mkdtempSync(join(tmpdir(), 'bruma-alma-')), 'alma.json')
    const state = { version: '0.4.1399', unreadable: false }
    const watcher = almaWatch({ file, probes: [], alive: async () => true,
      version: async () => { if (state.unreadable) throw new Error('没有 Info.plist'); return state.version } })
    return { file, state, watcher }
  }

  it('头一回只把现在的版本记成起点，不审；没换版本、不满 7 天都不审；换过版本又满 7 天才审，审完从这一版重新算', async () => {
    const { file, state, watcher } = watch()
    expect(await watcher.auditDue(start)).toBeUndefined()
    expect(JSON.parse(readFileSync(file, 'utf8')).audit).toEqual({ version: '0.4.1399', at: '2026-12-01T00:00:00.000Z' })
    // 一个月没换版本：不审。
    expect(await watcher.auditDue(start + 30 * day)).toBeUndefined()
    state.version = '0.4.1438'
    expect(await watcher.auditDue(start + AUDIT_MS - 1)).toBeUndefined()
    const due = await watcher.auditDue(start + AUDIT_MS)
    expect(due).toEqual({ from: { version: '0.4.1399', at: '2026-12-01T00:00:00.000Z' }, to: '0.4.1438' })
    watcher.audited(due!, start + AUDIT_MS)
    state.version = '0.4.1500'
    expect(await watcher.auditDue(start + AUDIT_MS + 6 * day)).toBeUndefined()
    expect((await watcher.auditDue(start + 2 * AUDIT_MS))?.from.version).toBe('0.4.1438')
  })

  it('两档记在同一个文件里，各写各的，不互相盖掉；读不到版本不审、也不记起点', async () => {
    const { file, state, watcher } = watch()
    state.unreadable = true
    expect(await watcher.auditDue(start)).toBeUndefined()
    expect(() => readFileSync(file, 'utf8')).toThrow()
    state.unreadable = false
    await watcher.auditDue(start)
    watcher.remember({ version: '0.4.1399', failures: [] })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ version: '0.4.1399', audit: { version: '0.4.1399' } })
    watcher.audited({ from: { version: '0.4.1399', at: '' }, to: '0.4.1438' }, start)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ version: '0.4.1399', failures: [], audit: { version: '0.4.1438' } })
  })

  it('审计的需求：编号带版本（同一段只递一次），只调研不改代码，说清看什么、资料在哪、报告写到哪', () => {
    const request = auditRequest({ from: { version: '0.4.1399', at: '2026-12-01T02:18:44.008Z' }, to: '0.4.1438' })
    expect(request.id).toBe('alma-audit-0.4.1438')
    expect(request.title).toBe('Alma 升级审计：0.4.1399 → 0.4.1438')
    for (const part of ['从 0.4.1399（2026-12-01 审过）升到了 0.4.1438', '不改代码、不开 PR', 'WRITES', 'alma cron add', 'herdr.space', 'hooks.json',
      'alma-native-updater/release-notes.json', 'yetone/alma-releases', 'docs/specs/alma-audit-0.4.1438.md', '回报 ready']) {
      expect(request.text).toContain(part)
    }
  })
})
