/** 线上版本：中台在 /health 里报自己的和连着的执行方的版本，两边都换上同一个提交才算上线（bruma 自己交付自己时核对用）。 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fixedJudge, parseHubConfig, type FixedAnswer } from '../../server/hub/config.ts'
import { Hub } from '../../server/hub/hub.ts'
import { released, startServer, type Running } from '../../server/hub/server.ts'
import { Executor } from '../../mac/executor/mac.ts'

let running: Running | undefined
const stops: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  await running?.close(); running = undefined
})

async function serve(version?: () => string | undefined) {
  const config = parseHubConfig('owner: me\njudge: { mode: herdr }\n')
  const hub = new Hub({ owner: config.owner, projects: config.projects, judge: fixedJudge(config.judge as FixedAnswer) })
  running = await startServer(hub, { port: 0, tickMs: 60_000, ...(version ? { version } : {}) })
  const base = `http://127.0.0.1:${running.port}`
  const health = async () => await (await fetch(`${base}/health`)).json() as any
  /** 起一个真的执行方连上来（不扫项目、不查 GitHub）。 */
  const executor = (version?: string) => {
    const stop = new Executor({ hub: base, worker: 'mac-1', host: 'mac', workRoot: mkdtempSync(join(tmpdir(), 'bruma-release-')), log: () => {}, checkMs: 60_000, scanMs: 60_000, retryMs: 20,
      ...(version ? { version } : {}) }).start()
    stops.push(stop)
    return stop
  }
  const until = async (check: (body: any) => boolean) => {
    for (let i = 0; i < 100; i++) { const body = await health(); if (check(body)) return body; await new Promise(resolve => setTimeout(resolve, 20)) }
    throw new Error('等不到')
  }
  return { health, executor, until }
}

describe('线上版本', () => {
  it('/health 带中台的版本和连着的执行方；执行方断开就不算', async () => {
    const { health, executor, until } = await serve(() => 'abc1234')
    expect(await health()).toEqual({ ok: true, version: 'abc1234', executors: [] })
    const stop = executor('abc1234')
    expect(await until(body => body.executors.length === 1)).toEqual({ ok: true, version: 'abc1234', executors: [{ worker: 'mac-1', host: 'mac', version: 'abc1234' }] })
    await stop(); stops.length = 0
    await until(body => body.executors.length === 0)
  })

  it('版本每次现读：发布时中台的代码没变、只换了 VERSION，不重启也报新版本', async () => {
    let current = 'old'
    const { health } = await serve(() => current)
    expect((await health()).version).toBe('old')
    current = 'new'
    expect((await health()).version).toBe('new')
  })

  it('开发目录里起的（没有 VERSION）两边都不报版本', async () => {
    const { executor, until } = await serve()
    executor()
    expect(await until(body => body.executors.length === 1)).toEqual({ ok: true, executors: [{ worker: 'mac-1', host: 'mac' }] })
  })

  it('两边是同一个版本才说得出线上版本', () => {
    const mac = (version?: string) => ({ worker: 'mac-1', host: 'mac', ...(version ? { version } : {}) })
    expect(released({ ok: true, version: 'new', executors: [mac('new')] })).toBe('new')
    expect(released({ ok: true, version: 'new', executors: [mac('old')] }), '执行方还没换上').toBeUndefined()
    expect(released({ ok: true, version: 'new', executors: [] }), '执行方没连上（正在换代码）').toBeUndefined()
    expect(released({ ok: true, version: 'new', executors: [mac('new'), mac()] }), '有一个说不出版本').toBeUndefined()
    expect(released({ ok: true, executors: [mac('new')] }), '中台没有版本').toBeUndefined()
  })
})
