import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const cli = fileURLToPath(new URL('../../bin/boxci.mjs', import.meta.url))

test('PR31 CLI and Worker serialize different projects sharing one cache', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pr31-queue-'))
  const env = { ...process.env, HOME: root, BOXCI_HOME: join(root, 'cache'), BRUMA_RUN_DIR: undefined, BRUMA_CONFIG_REVISION: undefined, BRUMA_TEST_FILES: undefined, NODE_TEST_CONTEXT: undefined, GIT_CONFIG_NOSYSTEM: '1' }
  const running = []
  t.after(async () => {
    writeFileSync(join(root, 'release'), '')
    for (const p of running) {
      if (p.child.exitCode === null && !p.child.signalCode) p.child.kill('SIGTERM')
      await Promise.race([p.done, delay(2500)])
    }
    rmSync(root, { recursive: true, force: true })
  })
  function project(name) {
    const cwd = join(root, name)
    mkdirSync(join(cwd, '.bruma'), { recursive: true })
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', ...args], { cwd, env, encoding: 'utf8' }).trim()
    git('init', '-q')
    writeFileSync(join(cwd, '.bruma/project.yml'), JSON.stringify({ box: 'worker', local: ['hold', 'probe'], stages: { hold: 'mkdir "$HOME/busy" || exit 1; while [ ! -e "$HOME/release" ]; do sleep 0.05; done; rmdir "$HOME/busy"', probe: 'touch "$HOME/probed"; test ! -e "$HOME/busy"' } }))
    git('add', '-f', '.bruma/project.yml')
    git('commit', '-qm', 'fixture')
    return { cwd, head: git('rev-parse', 'HEAD') }
  }
  function start(project, stage, workerDir) {
    const child = spawn(process.execPath, [cli, 'run', stage], { cwd: project.cwd, env: { ...env, BRUMA_RUN_DIR: workerDir }, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    for (const pipe of [child.stdout, child.stderr]) pipe.setEncoding('utf8').on('data', text => { output += text })
    const done = once(child, 'close').then(([code, signal]) => ({ code, signal }))
    const p = { child, done, text: () => output }
    running.push(p)
    return p
  }
  async function until(p, condition) {
    const limit = Date.now() + 12000
    while (!condition()) {
      assert.ok(p.child.exitCode === null && !p.child.signalCode && Date.now() < limit, `Expected progress before exit or timeout: ${p.text()}`)
      await delay(25)
    }
  }
  const alpha = project('alpha'), beta = project('beta')
  for (const workerFirst of [false, true]) {
    const workerDir = join(root, workerFirst ? 'worker-first' : 'worker-second')
    mkdirSync(workerDir)
    for (const name of ['release', 'probed']) rmSync(join(root, name), { force: true })
    const first = start(alpha, 'hold', workerFirst ? workerDir : undefined)
    await until(first, () => existsSync(join(root, 'busy')))
    const second = start(beta, 'probe', workerFirst ? undefined : workerDir)
    await until(second, () => /排队/.test(second.text()) || existsSync(join(root, 'probed')))
    assert.equal(existsSync(join(root, 'probed')), false, `Second project ran while alpha was busy: ${second.text()}`)
    const notice = second.text().split('\n').find(line => line.includes('排队'))
    assert.ok(notice, second.text())
    assert.match(notice, /alpha/)
    assert.match(notice, workerFirst ? /Worker/i : /CLI|另一轮本机 boxci/i)
    assert.ok(notice.includes(String(first.child.pid)), notice)
    await delay(2200)
    assert.equal(existsSync(join(root, 'probed')), false, 'Waiter must remain blocked across multiple polling intervals')
    writeFileSync(join(root, 'release'), '')
    await until(first, () => first.child.exitCode !== null || !!first.child.signalCode)
    await until(second, () => second.child.exitCode !== null || !!second.child.signalCode)
    assert.equal((await first.done).code, 0, first.text())
    assert.equal((await second.done).code, 0, second.text())
    assert.equal((second.text().match(/排队/g) ?? []).length, 1, second.text())
    assert.ok(existsSync(join(root, 'probed')))
    const result = JSON.parse(readFileSync(join(workerDir, 'result.json'), 'utf8'))
    assert.equal(result.head, workerFirst ? alpha.head : beta.head)
  }
})
