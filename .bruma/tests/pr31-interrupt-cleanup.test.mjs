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

test('PR31 SIGINT and SIGTERM stop the local group before cleanup and permit another run', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pr31-interrupt-'))
  const cwd = join(root, 'interruptproject')
  const env = { ...process.env, HOME: root, TMPDIR: join(root, 'tmp'), BOXCI_HOME: join(root, 'cache'), BRUMA_RUN_DIR: undefined, BRUMA_CONFIG_REVISION: undefined, BRUMA_TEST_FILES: undefined, NODE_TEST_CONTEXT: undefined, GIT_CONFIG_NOSYSTEM: '1' }
  mkdirSync(env.TMPDIR)
  mkdirSync(join(cwd, '.bruma'), { recursive: true })
  const started = []
  t.after(async () => {
    writeFileSync(join(root, 'escape'), '')
    for (const p of started) {
      if (p.child.exitCode === null && !p.child.signalCode) p.child.kill('SIGTERM')
      await Promise.race([p.done, delay(2000)])
    }
    rmSync(root, { recursive: true, force: true })
  })
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', ...args], { cwd, env })
  git('init', '-q')
  const hold = `trap 'test -d "$here" && touch "$HOME/stopped"; rm -f "$HOME/busy"; exit 143' TERM INT; here="$PWD"; printf '%s' "$here" > "$HOME/workpath"; touch "$HOME/busy"; while [ ! -e "$HOME/escape" ]; do sleep 0.05; done`
  writeFileSync(join(cwd, '.bruma/project.yml'), JSON.stringify({ box: 'worker', local: ['hold', 'probe'], stages: { hold, probe: 'test ! -e "$HOME/busy" && touch "$HOME/probed"' } }))
  git('add', '-f', '.bruma/project.yml')
  git('commit', '-qm', 'fixture')
  function start(stage) {
    const child = spawn(process.execPath, [cli, 'run', stage], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { output += chunk })
    const p = { child, done: once(child, 'close').then(([code, signal]) => ({ code, signal })), text: () => output }
    started.push(p)
    return p
  }
  async function waitFor(p, predicate) {
    const deadline = Date.now() + 10000
    while (!predicate()) {
      assert.ok(Date.now() < deadline, `Timed out: ${p.text()}`)
      await delay(20)
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    for (const name of ['busy', 'stopped', 'probed', 'workpath']) rmSync(join(root, name), { force: true })
    const first = start('hold')
    await waitFor(first, () => existsSync(join(root, 'busy')) || first.child.exitCode !== null)
    assert.ok(existsSync(join(root, 'busy')), first.text())
    const work = readFileSync(join(root, 'workpath'), 'utf8')
    assert.ok(existsSync(work), work)
    assert.ok(first.child.kill(signal))
    await waitFor(first, () => first.child.exitCode !== null || !!first.child.signalCode)
    await first.done
    assert.ok(existsSync(join(root, 'stopped')), `${signal}: stage did not run its shutdown handler while the workspace existed: ${first.text()}`)
    assert.equal(existsSync(join(root, 'busy')), false, `${signal}: stage remained active`)
    assert.equal(existsSync(work), false, `${signal}: temporary checkout was not removed`)
    const probe = start('probe')
    await waitFor(probe, () => probe.child.exitCode !== null || !!probe.child.signalCode)
    assert.equal((await probe.done).code, 0, probe.text())
    assert.ok(existsSync(join(root, 'probed')), `${signal}: next local run did not execute`)
  }
})
