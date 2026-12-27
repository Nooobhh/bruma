import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

async function schedulerFixture() {
  const url = new URL('../../test/mac/task-scheduler.test.mjs', import.meta.url)
  const source = readFileSync(url, 'utf8').split(/^test\(/m)[0]
    .replace(/from\s+(['"])(\.[^'"]+)\1/g, (_, quote, path) => `from ${JSON.stringify(new URL(path, url).href)}`)
  return import('data:text/javascript;base64,' + Buffer.from(source + '\nexport { fixture, step, sha }').toString('base64'))
}

test('PR10: a force-push while a PR is queued creates a fresh snapshot and cancels the stale one', { timeout: 10000 }, async t => {
  const { fixture, step, sha } = await schedulerFixture()
  const { make, project, state, source } = fixture(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const events = []
  const queue = make({
    source: (...args) => ({ ...source(...args), async remember() { events.push('remember') } }),
    ship: ({ task }) => [step('执行', async () => {
      if (task.number === 1) {
        entered.resolve()
        await release.promise
      } else events.push(task.head)
    })]
  })
  const blocker = queue.shipPull(project, 1)
  await entered.promise
  events.length = 0
  let timer
  try {
    const expired = Symbol('deadline')
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => resolve(expired), 2000)
    })
    const original = queue.shipPull(project, 2)
    const originalAck = await Promise.race([original.queued, deadline])
    assert.notStrictEqual(originalAck, expired, 'A queued PR snapshot was not acknowledged independently of execution')
    const originalHead = originalAck.task.head
    state.pulls[1].head.sha = sha(902)
    const updated = queue.shipPull(project, 2)
    const updatedAck = await Promise.race([updated.queued, deadline])
    assert.notStrictEqual(updatedAck, expired, 'The updated PR snapshot was not acknowledged independently of execution')
    assert.notEqual(originalHead, sha(902))
    assert.equal(updatedAck.task.head, sha(902))
    assert.equal(originalAck.task.head, originalHead)
    assert.notStrictEqual(updatedAck.task, originalAck.task)
    assert.equal(updatedAck.task.state, 'queued')
    assert.deepEqual(events, [], 'Read-only admission must not update local references')
    release.resolve()
    await blocker.done
    assert.equal((await original.done).state, 'cancelled')
    assert.equal((await updated.done).state, 'success')
    assert.deepEqual(events, ['remember', sha(902)], 'Only the current snapshot may update the branch and execute')
  } finally {
    clearTimeout(timer)
    release.resolve()
  }
})
