import test from 'node:test'
import assert from 'node:assert/strict'
import { taskSource } from '../../mac/executor/task-github.mjs'

test('PR27: a stale base cannot hide a malformed PR head SHA', async () => {
  const repo = 'example/widget'
  const branch = 'trunk'
  const base = 'a'.repeat(40)
  const row = {
    number: 41, state: 'open', draft: false, labels: [],
    head: { ref: 'fix-widget', sha: 'not-a-commit', repo: { full_name: repo } },
    base: { ref: branch, sha: 'b'.repeat(40), repo: { full_name: repo } }
  }
  const source = taskSource({ repo }, async route => {
    assert.match(route, /\/pulls\?/)
    return [row]
  }, () => {})
  const found = []
  await assert.rejects(async () => {
    for await (const task of source.pulls({ branch, base })) found.push(task)
  }, error => {
    assert.match(error.message, /PR #41\b/)
    assert.match(error.message, /无效|invalid|malformed/i)
    return true
  })
  assert.deepEqual(found, [])
})
