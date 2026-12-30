import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { acquireLocalLock } from '../../mac/cli/boxci-lock.mjs'

const cli = fileURLToPath(new URL('../../bin/boxci.mjs', import.meta.url))

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'boxci-queue-')), cwd = join(home, 'sample')
  const cache = join(home, 'cache'), result = join(home, 'worker'), lock = join(cache, 'local.lock')
  const env = { PATH: '/usr/bin:/bin', HOME: home, BOXCI_HOME: cache }
  const children = []
  t.after(async () => {
    writeFileSync(join(home, 'release'), '')
    for (const { child, done } of children) {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
      await Promise.race([done, delay(3000)])
    }
    rmSync(home, { recursive: true, force: true })
  })
  for (const dir of [cwd, cache, result, join(cwd, '.bruma')]) mkdirSync(dir, { recursive: true })
  const git = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@localhost', ...args], { cwd, env, encoding: 'utf8' }).trim()
  git('init', '-q')
  writeFileSync(join(cwd, '.bruma/project.yml'), JSON.stringify({ box: 'worker', local: ['hold', 'probe'], stages: {
    hold: 'trap "rmdir \\\"$HOME/busy\\\" 2>/dev/null || true" EXIT; trap "exit 143" TERM INT; mkdir "$HOME/busy"; while [ ! -e "$HOME/release" ]; do sleep 0.05; done',
    probe: 'test ! -e "$HOME/busy"',
  } }))
  git('add', '-f', '.bruma/project.yml'); git('commit', '-qm', 'init')
  function run(stage, worker = false) {
    const child = spawn(process.execPath, [cli, 'run', stage], { cwd, env: worker ? { ...env, BRUMA_RUN_DIR: result } : env })
    let output = ''
    const append = chunk => { output += chunk }
    child.stdout.setEncoding('utf8').on('data', append)
    child.stderr.setEncoding('utf8').on('data', append)
    const done = once(child, 'close').then(([code]) => code)
    children.push({ child, done })
    async function until(ready) {
      const deadline = Date.now() + 5000
      while (!ready(output)) {
        if (child.exitCode !== null || child.signalCode || Date.now() >= deadline) assert.fail(output || (child.exitCode !== null || child.signalCode ? `提前退出：${child.exitCode ?? child.signalCode}` : '等待超时'))
        await delay(20)
      }
    }
    return { child, done, until, output: () => output }
  }
  return { home, lock, result, run, head: git('rev-parse', 'HEAD') }
}

for (const worker of [true, false]) test(`${worker ? 'Worker' : 'CLI'} 先持锁，另一方只提示一次并排队，不并行执行`, async t => {
  const { home, lock, result, run, head } = fixture(t)
  const first = run('hold', worker)
  await first.until(() => existsSync(join(home, 'busy')))
  const second = run('probe', !worker)
  await second.until(text => text.includes('排队'))
  const holder = JSON.parse(readFileSync(lock, 'utf8'))
  assert.equal(holder.pid, first.child.pid)
  assert.equal(holder.source, worker ? 'worker' : 'cli')
  assert.equal(holder.project, 'sample')
  assert.deepEqual(holder.stages, ['hold'])
  assert.ok(holder.token && Date.parse(holder.startedAt))
  assert.match(second.output(), new RegExp(`${worker ? 'Bruma Worker' : '另一轮本机 boxci'}.*sample.*PID ${holder.pid}`))
  writeFileSync(join(home, 'release'), '')
  await first.done
  assert.equal(await second.done, 0, second.output())
  assert.equal(second.output().match(/排队/g).length, 1)
  assert.equal(JSON.parse(readFileSync(join(result, 'result.json'))).head, head)
  assert.equal(readFileSync(lock, 'utf8'), '')
})

for (const signal of ['SIGINT', 'SIGTERM']) test(`${signal} 停止本机任务并释放锁、清理工作目录并允许下一轮运行`, async t => {
  const { home, lock, run } = fixture(t)
  const before = new Set((await import('node:fs')).readdirSync(tmpdir()).filter(name => name.startsWith('boxci-sample-')))
  const first = run('hold')
  await first.until(() => existsSync(join(home, 'busy')))
  first.child.kill(signal)
  await first.done
  assert.equal(readFileSync(lock, 'utf8'), '')
  assert.ok(!existsSync(join(home, 'busy')))
  const deadline = Date.now() + 2000
  let after
  do {
    after = (await import('node:fs')).readdirSync(tmpdir()).filter(name => name.startsWith('boxci-sample-'))
    if (!after.some(name => !before.has(name))) break
    await delay(20)
  } while (Date.now() < deadline)
  assert.deepEqual(after.filter(name => !before.has(name)), [])
  const probe = run('probe')
  assert.equal(await probe.done, 0, probe.output())
})

test('接管死亡 PID 的旧锁，释放时不能删掉同 PID 的新 token', async t => {
  const { home, lock, run } = fixture(t)
  const dead = spawn(process.execPath, ['-e', ''])
  await once(dead, 'close')
  writeFileSync(lock, String(dead.pid))
  const first = run('hold')
  await first.until(() => existsSync(join(home, 'busy')))
  const replacement = JSON.stringify({ ...JSON.parse(readFileSync(lock)), token: 'replacement' })
  writeFileSync(lock, replacement)
  writeFileSync(join(home, 'release'), '')
  await first.done
  assert.equal(readFileSync(lock, 'utf8'), replacement)
  writeFileSync(lock, '')
  const next = run('probe')
  assert.equal(await next.done, 0, next.output())
  assert.equal(readFileSync(lock, 'utf8'), '')
})

test('非 macOS 接管死进程锁并关闭文件描述符', async t => {
  const home = mkdtempSync(join(tmpdir(), 'boxci-lock-portable-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const lock = join(home, 'local.lock')
  writeFileSync(lock, JSON.stringify({ pid: 99999999, token: 'dead' }))
  const release = await acquireLocalLock({ home, project: 'sample', stages: ['test'], source: 'cli', platform: 'linux', intervalMs: 10 })
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, process.pid)
  release()
  assert.equal(existsSync(lock), false)
})
