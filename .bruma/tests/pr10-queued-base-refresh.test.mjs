import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

async function schedulerFixture() {
  const url = new URL('../../test/mac/task-scheduler.test.mjs', import.meta.url)
  const source = readFileSync(url, 'utf8').split(/^test\(/m)[0]
    .replace(/from\s+(['"])(\.[^'"]+)\1/g, (_, quote, path) => `from ${JSON.stringify(new URL(path, url).href)}`)
  return import('data:text/javascript;base64,' + Buffer.from(source + '\nexport { fixture, step, sha, target }').toString('base64'))
}

test('PR10: an unchanged PR head against an advanced default branch is not deduplicated onto the old base', { timeout: 10000 }, async t => {
  const { fixture, step, sha, target } = await schedulerFixture()
  const { make, project, state, source } = fixture(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const events = []
  const queue = make({
    source: (...args) => ({ ...source(...args), async remember() { events.push('remember') } }),
    ship: ({ task }) => [step('执行', async () => {
      if (task.number === 1) {
        entered.resolve()
        await release.promise
      } else events.push(task.base)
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
    const old = queue.shipPull(project, 2)
    const oldAck = await Promise.race([old.queued, deadline])
    assert.notStrictEqual(oldAck, expired, 'Base refresh waited for execution instead of completing admission')
    state.base = sha(903)
    state.pulls[1].base.sha = state.base
    const fresh = queue.shipPull(project, 2)
    const freshAck = await Promise.race([fresh.queued, deadline])
    assert.notStrictEqual(freshAck, expired, 'The advanced base waited for execution instead of completing admission')
    assert.equal(freshAck.task.head, oldAck.task.head)
    assert.notEqual(freshAck.task.base, oldAck.task.base)
    assert.equal(freshAck.task.base, state.base)
    assert.notStrictEqual(freshAck.task, oldAck.task)
    assert.deepEqual(events, [])
    release.resolve()
    await blocker.done
    assert.equal((await old.done).state, 'cancelled')
    assert.equal((await fresh.done).state, 'success')
    assert.deepEqual(events, ['remember', sha(903)])
    assert.equal(queue.status().branches[project.repo].base, sha(903))
  } finally {
    clearTimeout(timer)
    release.resolve()
  }
})
