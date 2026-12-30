import test from 'node:test'
import assert from 'node:assert/strict'
import { taskSource } from '../../mac/executor/task-github.mjs'

test('PR27: skipping a stale PR does not suppress an error on a later PR', async () => {
  const repo = 'example/widget'
  const branch = 'trunk'
  const base = 'a'.repeat(40)
  const pull = (number, head, sha) => ({
    number, state: 'open', draft: false, labels: [],
    head: { ref: `work-${number}`, sha: head, repo: { full_name: repo } },
    base: { ref: branch, sha, repo: { full_name: repo } }
  })
  const rows = [pull(51, 'c'.repeat(40), 'b'.repeat(40)), pull(52, 'invalid', base)]
  const source = taskSource({ repo }, async route => {
    assert.match(route, /\/pulls\?/)
    return rows
  }, () => {})
  const tasks = []
  await assert.rejects(async () => {
    for await (const task of source.pulls({ branch, base })) tasks.push(task)
  }, error => {
    assert.match(error.message, /PR #52\b/)
    assert.doesNotMatch(error.message, /PR #51\b/)
    return true
  })
  assert.deepEqual(tasks, [])
})
