import test from 'node:test'
import assert from 'node:assert/strict'
import { taskSource } from '../../mac/executor/task-github.mjs'

test('PR27: a full page of stale PRs does not prevent discovery on the next page', async () => {
  const repo = 'example/widget'
  const branch = 'trunk'
  const base = 'a'.repeat(40)
  const old = 'b'.repeat(40)
  const pull = (number, sha) => ({
    number, state: 'open', draft: false, labels: [],
    head: { ref: `work-${number}`, sha: number.toString(16).padStart(40, '0'), repo: { full_name: repo } },
    base: { ref: branch, sha, repo: { full_name: repo } }
  })
  const first = Array.from({ length: 100 }, (_, i) => pull(i + 1, old))
  const last = pull(101, base)
  const routes = []
  const source = taskSource({ repo }, async route => {
    assert.match(route, /\/pulls\?/)
    routes.push(route)
    assert.ok(routes.length <= 2, 'unexpected request beyond the final page')
    return routes.length === 1 ? first : [last]
  }, () => {})
  const found = []
  await assert.doesNotReject(async () => {
    for await (const task of source.pulls({ branch, base })) found.push(task)
  }, 'a full page of stale PRs must not abort paginated discovery')
  assert.equal(routes.length, 2)
  assert.notEqual(routes[0], routes[1], 'pagination must advance to a different page')
  assert.deepEqual(found.map(task => [task.number, task.head, task.base]), [[101, last.head.sha, base]])
})
