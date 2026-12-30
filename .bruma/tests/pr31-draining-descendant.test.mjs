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

test('PR31 interrupted run retains its checkout and lock while a redirected descendant drains', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pr31-drain-'))
  const cwd = join(root, 'drainproject')
  const env = { ...process.env, HOME: root, BOXCI_HOME: join(root, 'cache'), TMPDIR: join(root, 'tmp'), BRUMA_RUN_DIR: undefined, BRUMA_CONFIG_REVISION: undefined, BRUMA_TEST_FILES: undefined, NODE_TEST_CONTEXT: undefined, GIT_CONFIG_NOSYSTEM: '1', PR31_NODE: process.execPath }
  mkdirSync(env.TMPDIR)
  mkdirSync(join(cwd, '.bruma'), { recursive: true })
  const children = []
  const marker = name => join(root, name)
  t.after(async () => {
    writeFileSync(marker('allow-exit'), '')
    for (const p of children) {
      if (p.child.exitCode === null && !p.child.signalCode) p.child.kill('SIGTERM')
      await Promise.race([p.done, delay(2000)])
    }
    const deadline = Date.now() + 2000
    while (existsSync(marker('ready')) && !existsSync(marker('finished')) && Date.now() < deadline) await delay(20)
    rmSync(root, { recursive: true, force: true })
  })
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid', ...args], { cwd, env })
  git('init', '-q')
  writeFileSync(join(cwd, 'drain.mjs'), `import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const mark = name => join(process.env.HOME, name)
const work = process.cwd()
process.on('SIGTERM', () => writeFileSync(mark('draining'), ''))
process.on('SIGINT', () => writeFileSync(mark('draining'), ''))
writeFileSync(mark('ready'), work)
const deadline = Date.now() + 25000
setInterval(() => {
  if (existsSync(mark('allow-exit')) || Date.now() > deadline) {
    writeFileSync(mark('finished'), existsSync(work) ? 'checkout-present' : 'checkout-missing')
    process.exit(0)
  }
}, 20)
`)
  const hold = '"$PR31_NODE" drain.mjs > "$HOME/descendant.log" 2>&1 & child=$!; wait "$child"'
  writeFileSync(join(cwd, '.bruma/project.yml'), JSON.stringify({ box: 'worker', local: ['hold', 'probe'], stages: { hold, probe: 'touch "$HOME/probed"; test -f "$HOME/finished"' } }))
  git('add', '-f', '.bruma/project.yml', 'drain.mjs')
  git('commit', '-qm', 'fixture')
  function start(stage) {
    const child = spawn(process.execPath, [cli, 'run', stage], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { output += text })
    const p = { child, done: once(child, 'close').then(([code]) => code), text: () => output }
    children.push(p)
    return p
  }
  async function until(condition, message) {
    const deadline = Date.now() + 10000
    while (!condition()) {
      assert.ok(Date.now() < deadline, `${message}: ${children.map(p => p.text()).join('\n')}`)
      await delay(20)
    }
  }
  const first = start('hold')
  await until(() => existsSync(marker('ready')) && readFileSync(marker('ready'), 'utf8').length > 0, 'Descendant did not start')
  const work = readFileSync(marker('ready'), 'utf8')
  assert.ok(first.child.kill('SIGTERM'))
  await until(() => existsSync(marker('draining')), 'Descendant did not receive shutdown notification')
  const second = start('probe')
  await until(() => /排队/.test(second.text()) || existsSync(marker('probed')) || !existsSync(work), 'No observable queue or cleanup state')
  assert.ok(existsSync(work), 'The checkout was removed before the descendant finished its shutdown handler')
  assert.equal(existsSync(marker('probed')), false, 'Another local run started before the old process group drained')
  assert.match(second.text(), /排队/)
  assert.equal(first.child.exitCode, null, 'The supervising CLI exited before the descendant')
  writeFileSync(marker('allow-exit'), '')
  await until(() => existsSync(marker('finished')) && second.child.exitCode !== null, 'Next run did not resume after shutdown')
  assert.equal(readFileSync(marker('finished'), 'utf8'), 'checkout-present')
  assert.equal(await second.done, 0, second.text())
  await first.done
  assert.equal(existsSync(work), false)
})
