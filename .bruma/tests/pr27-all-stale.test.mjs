import test from 'node:test'
import assert from 'node:assert/strict'
import { taskSource } from '../../mac/executor/task-github.mjs'

test('PR27: a repository containing only stale PRs completes discovery with no PR tasks', async () => {
  const repo = 'example/widget'
  const branch = 'release/current'
  const base = 'a'.repeat(40)
  const rows = [1, 2].map(number => ({
    number, state: 'open', draft: false, labels: [],
    head: { ref: `work-${number}`, sha: String(number).repeat(40), repo: { full_name: repo } },
    base: { ref: branch, sha: (number === 1 ? 'b' : 'c').repeat(40), repo: { full_name: repo } }
  }))
  let requests = 0
  const source = taskSource({ repo }, async route => {
    assert.match(route, /\/pulls\?/)
    requests++
    return rows
  }, () => {})
  const tasks = []
  await assert.doesNotReject(async () => {
    for await (const task of source.pulls({ branch, base })) tasks.push(task)
  }, 'discovery must complete normally when every PR has a stale base')
  assert.equal(requests, 1)
  assert.deepEqual(tasks, [])
})
