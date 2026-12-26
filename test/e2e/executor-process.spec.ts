/** bin/executor.mjs：执行方自己一个进程（Bruma.app 起它）。真起进程连临时中台；代码放临时的“发布目录”，项目目录是空的、定时器调长，不碰 GitHub 和 Alma。 */
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { fixedJudge, parseHubConfig, type FixedAnswer } from '../../server/hub/config.ts'
import { Hub } from '../../server/hub/hub.ts'
import { startServer, type Running } from '../../server/hub/server.ts'

const REPO = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '')
const NODE_MODULES = (() => {
  for (let dir = REPO; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules')
    if (existsSync(join(candidate, 'yaml'))) return candidate
    if (dirname(dir) === dir) throw new Error(`找不到含 yaml 的 node_modules（起自 ${REPO}）`)
  }
})()
let running: Running | undefined
const children: ChildProcess[] = []
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill('SIGKILL')
  await running?.close(); running = undefined
})

async function setup(idleCheckMs = 1_000) {
  const root = mkdtempSync(join(tmpdir(), 'bruma-executor-process-'))
  const release = join(root, 'release'), home = join(root, 'home')
  for (const dir of ['mac', 'shared', 'bin']) cpSync(join(REPO, dir), join(release, dir), { recursive: true })
  cpSync(join(REPO, 'package.json'), join(release, 'package.json'))
  symlinkSync(NODE_MODULES, join(release, 'node_modules'))
  writeFileSync(join(release, 'VERSION'), 'v1\n')
  for (const dir of [home, join(root, 'projects'), join(root, 'work')]) mkdirSync(dir, { recursive: true })

  const config = parseHubConfig('owner: me\njudge: { mode: herdr }\n')
  running = await startServer(new Hub({ owner: config.owner, projects: config.projects, judge: fixedJudge(config.judge as FixedAnswer) }), { port: 0, tickMs: 60_000 })
  const hub = `http://127.0.0.1:${running.port}`
  const log = join(root, 'executor.log')
  const settings = join(root, 'executor.json')
  writeFileSync(settings, JSON.stringify({ repo: release, hub, worker: 'mac-1', host: 'mac', workRoot: join(root, 'work'), projectsRoot: join(root, 'projects'), log,
    checkMs: 60_000, scanMs: 60_000, retryMs: 20, idleCheckMs }))
  const child = spawn(process.execPath, [join(release, 'bin', 'executor.mjs'), '--settings', settings], { env: { PATH: process.env.PATH, HOME: home }, stdio: 'ignore' })
  children.push(child)
  const exited = new Promise<number | null>(resolve => { child.on('exit', code => { resolve(code) }) })
  const executors = async () => ((await (await fetch(`${hub}/health`)).json()) as { executors: { version?: string }[] }).executors
  const until = async (check: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 300; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)) }
    throw new Error(`等不到：${what}\n${existsSync(log) ? readFileSync(log, 'utf8') : '（没有日志）'}`)
  }
  await until(async () => (await executors()).some(item => item.version === 'v1'), '执行方以 v1 连上中台')
  return { release, child, exited, executors, until, logged: () => readFileSync(log, 'utf8') }
}

describe('执行方的常驻进程', () => {
  it('SIGHUP：在进程里换上发布目录里的新代码，连中台报新版本；手上没活就退出，等 Bruma.app 重起', async () => {
    const { release, child, exited, executors, until, logged } = await setup()
    writeFileSync(join(release, 'VERSION'), 'v2\n')
    child.kill('SIGHUP')
    await until(async () => (await executors()).some(item => item.version === 'v2'), '新执行方以 v2 连上中台')
    expect(logged()).toMatch(/换上新代码（v2）/)
    expect(await exited).toBe(0)
    expect(logged()).toMatch(/换过代码、手上的活都完了，退出由 Bruma.app 重起/)
    await until(async () => (await executors()).length === 0, '退出后中台上没有执行方')
  }, 30_000)

  // 规则：换过代码、手上的活都完了就退出。交付过的仓库在 lanes 里留着跑完的链尾，它不算手上的活。
  it('交付过之后换代码：lanes 里只剩跑完的链尾，不算手上的活；还在交付的等它完了才退', async () => {
    const { release, child, exited, executors, until } = await setup()
    // 发布目录的代码一加载就像交付过一次（留下一条跑完的链尾），还有一个交付 2 秒后才完
    appendFileSync(join(release, 'mac', 'executor', 'mac.ts'), "\nsharedInFlight().lanes.set('o/r', Promise.resolve()); sharedInFlight().delivering.add('o/r#1')"
      + "; setTimeout(() => { sharedInFlight().delivering.delete('o/r#1') }, 2_000)\n")
    writeFileSync(join(release, 'VERSION'), 'v2\n')
    child.kill('SIGHUP')
    await until(async () => (await executors()).some(item => item.version === 'v2'), '新执行方以 v2 连上中台')
    await new Promise(resolve => setTimeout(resolve, 1_200))
    expect(child.exitCode, '还在交付，不退').toBeNull()
    await until(() => child.exitCode !== null, '换过代码、手上空了就退出')
    expect(await exited).toBe(0)
  }, 30_000)

  it('新代码加载不起来：接着用原来的，进程不退', async () => {
    const { release, child, exited, executors, until, logged } = await setup()
    appendFileSync(join(release, 'mac', 'executor', 'mac.ts'), '\nexport const broken = (\n')
    writeFileSync(join(release, 'VERSION'), 'v2\n')
    child.kill('SIGHUP')
    await until(async () => /新代码起不来，接着用原来的（v1）/.test(logged()), '报加载失败')
    await new Promise(resolve => setTimeout(resolve, 2_500))
    expect(child.exitCode, '没换成就不算换过：过了两轮空闲检查也不退').toBeNull()
    expect((await executors()).map(item => item.version)).toEqual(['v1'])
    child.kill('SIGTERM')
    expect(await exited).toBe(0)
    expect(logged()).toMatch(/收到 SIGTERM，停下退出/)
  }, 30_000)

  // 规则：换代码只在新代码真跑起来之后才算数；哪一步失败，都回到原来那份接着在线，也不为“换过”退出去加载起不来的代码。
  it('新代码能加载、启动时出错：原来的执行方接着在线，日志报原来的版本', async () => {
    const { release, child, exited, executors, until, logged } = await setup()
    appendFileSync(join(release, 'mac', 'executor', 'mac.ts'), "\nExecutor.prototype.start = function () { throw new Error('启动出错') }\n")
    writeFileSync(join(release, 'VERSION'), 'v2\n')
    child.kill('SIGHUP')
    await until(async () => /新代码起不来，接着用原来的（v1）/.test(logged()), '报启动失败')
    await until(async () => (await executors()).map(item => item.version).join() === 'v1', '原来的执行方接着连着中台')
    child.kill('SIGTERM')
    expect(await exited).toBe(0)
  }, 30_000)

  it('换上过一次之后又来一份起不来的代码：接着用换上的那份，不为“换过”退出去', async () => {
    // 空闲检查调成 4 秒：两次换代码都在头一轮检查之前做完
    const { release, child, exited, executors, until, logged } = await setup(4_000)
    writeFileSync(join(release, 'VERSION'), 'v2\n')
    child.kill('SIGHUP')
    await until(async () => /换上新代码（v2）/.test(logged()), '换上 v2')
    appendFileSync(join(release, 'mac', 'executor', 'mac.ts'), '\nexport const broken = (\n')
    writeFileSync(join(release, 'VERSION'), 'v3\n')
    child.kill('SIGHUP')
    await until(async () => /新代码起不来，接着用原来的（v2）/.test(logged()), '报 v3 起不来')
    await new Promise(resolve => setTimeout(resolve, 5_000))
    expect(child.exitCode, '退出去的话 Bruma.app 重起会加载起不来的 v3，v2 也没了').toBeNull()
    expect((await executors()).map(item => item.version)).toEqual(['v2'])
    child.kill('SIGTERM')
    expect(await exited).toBe(0)
  }, 30_000)
})
