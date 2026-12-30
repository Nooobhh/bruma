import test from 'node:test'
import assert from 'node:assert/strict'
import { taskSource } from '../../mac/executor/task-github.mjs'

test('PR27: a malformed base SHA is reported rather than treated as stale', async () => {
  const repo = 'example/widget'
  const branch = 'trunk'
  const base = 'a'.repeat(40)
  const row = {
    number: 42, state: 'open', draft: false, labels: [],
    head: { ref: 'fix-widget', sha: 'd'.repeat(40), repo: { full_name: repo } },
    base: { ref: branch, sha: 'z'.repeat(40), repo: { full_name: repo } }
  }
  const source = taskSource({ repo }, async route => {
    assert.match(route, /\/pulls\?/)
    return [row]
  }, () => {})
  const found = []
  await assert.rejects(async () => {
    for await (const task of source.pulls({ branch, base })) found.push(task)
  }, error => {
    assert.match(error.message, /PR #42\b/)
    assert.match(error.message, /无效|invalid|malformed/i)
    return true
  })
  assert.deepEqual(found, [])
})
