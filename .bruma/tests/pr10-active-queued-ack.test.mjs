import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

// Reuse the repository's scheduler fixture without registering its test suite.
async function schedulerFixture() {
  const url = new URL('../../test/mac/task-scheduler.test.mjs', import.meta.url)
  const source = readFileSync(url, 'utf8').split(/^test\(/m)[0]
    .replace(/from\s+(['"])(\.[^'"]+)\1/g, (_, quote, path) => `from ${JSON.stringify(new URL(path, url).href)}`)
  return import('data:text/javascript;base64,' + Buffer.from(source + '\nexport { fixture, pr, step }').toString('base64'))
}

test('PR10: active and queued PRs acknowledge before the repository lane is released', { timeout: 10000 }, async t => {
  const { fixture, pr, step } = await schedulerFixture()
  const { make, project, state } = fixture(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const runs = []
  state.pulls = [pr(1)]
  const queue = make({ ship: ({ task }) => [step('执行', async () => {
    runs.push(task.number)
    if (task.number === 1) {
      entered.resolve()
      await release.promise
    }
  })] })
  await queue.scan([project])
  await entered.promise
  let timer
  try {
    state.pulls.push(pr(2))
    const active = queue.shipPull(project, 1)
    const waiting = queue.shipPull(project, 2)
    const expired = Symbol('deadline')
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => resolve(expired), 2000)
    })
    const replies = await Promise.race([Promise.all([active.queued, waiting.queued]), deadline])
    assert.notStrictEqual(replies, expired, 'Queue acknowledgment waited for the blocked repository lane')
    const [runningAck, queuedAck] = replies
    assert.equal(runningAck.task.state, 'running')
    assert.equal(queuedAck.task.state, 'queued')
    assert.equal(queuedAck.queued, true)
    const repeated = queue.shipPull(project, 2)
    const repeatedAck = await Promise.race([repeated.queued, deadline])
    assert.notStrictEqual(repeatedAck, expired, 'Repeated queue acknowledgment waited for the blocked repository lane')
    assert.strictEqual(repeatedAck.task, queuedAck.task)
    assert.strictEqual(active.task, runningAck.task)
    assert.deepEqual(runs, [1])
    let completed = false
    waiting.done.then(() => { completed = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(completed, false, 'The completion promise must not resolve with the acknowledgment')
    release.resolve()
    const [first, second, duplicate] = await Promise.all([active.done, waiting.done, repeated.done])
    assert.strictEqual(first, runningAck.task)
    assert.strictEqual(second, duplicate)
    assert.equal(second.state, 'success')
    assert.deepEqual(runs, [1, 2])
  } finally {
    clearTimeout(timer)
    release.resolve()
  }
})
