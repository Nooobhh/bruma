import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

async function schedulerFixture() {
  const url = new URL('../../test/mac/task-scheduler.test.mjs', import.meta.url)
  const source = readFileSync(url, 'utf8').split(/^test\(/m)[0]
    .replace(/from\s+(['"])(\.[^'"]+)\1/g, (_, quote, path) => `from ${JSON.stringify(new URL(path, url).href)}`)
  return import('data:text/javascript;base64,' + Buffer.from(source + '\nexport { fixture, step }').toString('base64'))
}

test('PR10: a local reference update failure does not poison the lane or prevent retrying the same snapshot', { timeout: 10000 }, async t => {
  const { fixture, step } = await schedulerFixture()
  const { make, project, source } = fixture(t)
  const events = []
  let failOnce = true
  const queue = make({
    source: (...args) => ({ ...source(...args), async remember() {
      events.push('remember')
      if (failOnce) {
        failOnce = false
        throw new Error('Temporary local reference lock contention')
      }
    } }),
    ship: ({ task }) => [step('执行', async () => { events.push(task.number) })]
  })
  const first = queue.shipPull(project, 1)
  const [ackOutcome] = await Promise.allSettled([first.queued])
  assert.equal(ackOutcome.status, 'fulfilled', `Local reference failure must not reject queue admission: ${ackOutcome.reason?.message ?? ''}`)
  const firstAck = ackOutcome.value
  assert.equal(firstAck.queued, true)
  const [doneOutcome] = await Promise.allSettled([first.done])
  assert.equal(doneOutcome.status, 'fulfilled', `Local reference failure must be reported as a task result: ${doneOutcome.reason?.message ?? ''}`)
  const failed = doneOutcome.value
  assert.notEqual(failed.state, 'success')
  assert.match(failed.reason, /Temporary local reference lock contention/)
  assert.deepEqual(events, ['remember'])
  assert.equal(queue.status().branches[project.repo], undefined)
  const retry = queue.shipPull(project, 1)
  const retryAck = await retry.queued
  assert.notStrictEqual(retryAck.task, firstAck.task)
  assert.equal((await retry.done).state, 'success')
  const followup = queue.shipPull(project, 2)
  assert.equal((await followup.done).state, 'success')
  assert.deepEqual(events, ['remember', 'remember', 1, 'remember', 2])
  assert.equal(queue.idle(), true)
})
