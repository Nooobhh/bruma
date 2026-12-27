import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

async function schedulerFixture() {
  const url = new URL('../../test/mac/task-scheduler.test.mjs', import.meta.url)
  const source = readFileSync(url, 'utf8').split(/^test\(/m)[0]
    .replace(/from\s+(['"])(\.[^'"]+)\1/g, (_, quote, path) => `from ${JSON.stringify(new URL(path, url).href)}`)
  return import('data:text/javascript;base64,' + Buffer.from(source + '\nexport { fixture, step, target }').toString('base64'))
}

test('PR10: invalid admission rejects both wait modes immediately and a corrected PR can be submitted again', { timeout: 10000 }, async t => {
  const { fixture, step, target } = await schedulerFixture()
  const { make, project, state, source } = fixture(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const events = []
  const queue = make({
    source: (...args) => ({ ...source(...args), async remember() { events.push('remember') } }),
    ship: ({ task }) => [step('执行', async () => {
      events.push(task.number)
      if (task.number === 1) {
        entered.resolve()
        await release.promise
      }
    })]
  })
  const blocker = queue.ship(project, target(1))
  await entered.promise
  let timer
  try {
    const expired = Symbol('deadline')
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => resolve(expired), 2000)
    })
    state.pulls[1].draft = true
    const rejected = queue.shipPull(project, 2)
    const outcomes = await Promise.race([Promise.allSettled([rejected.queued, rejected.done]), deadline])
    assert.notStrictEqual(outcomes, expired, 'PR validation was blocked behind an unrelated running task')
    assert.deepEqual(outcomes.map(result => result.status), ['rejected', 'rejected'])
    assert.ok(outcomes[0].reason instanceof Error)
    assert.equal(outcomes[0].reason.message, outcomes[1].reason.message)
    assert.equal(queue.status().tasks.some(task => task.number === 2), false)
    assert.deepEqual(events, [1])
    state.pulls[1].draft = false
    const corrected = queue.shipPull(project, 2)
    const ack = await Promise.race([corrected.queued, deadline])
    assert.notStrictEqual(ack, expired, 'Corrected PR admission was blocked behind an unrelated running task')
    assert.equal(ack.task.number, 2)
    assert.equal(ack.task.state, 'queued')
    assert.deepEqual(events, [1])
    release.resolve()
    await blocker.done
    assert.equal((await corrected.done).state, 'success')
    assert.deepEqual(events, [1, 'remember', 2])
  } finally {
    clearTimeout(timer)
    release.resolve()
  }
})
