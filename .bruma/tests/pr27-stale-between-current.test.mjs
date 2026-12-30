import test from 'node:test'
import assert from 'node:assert/strict'
import { taskSource } from '../../mac/executor/task-github.mjs'

test('PR27: a stale PR does not interrupt discovery of current PRs', async () => {
  const repo = 'example/widget'
  const branch = 'trunk'
  const base = 'a'.repeat(40)
  const old = 'b'.repeat(40)
  const pull = (number, sha) => ({
    number, state: 'open', draft: false, labels: [],
    head: { ref: `feature-${number}`, sha: String(number).repeat(40), repo: { full_name: repo } },
    base: { ref: branch, sha, repo: { full_name: repo } }
  })
  const rows = [pull(1, base), pull(2, old), pull(3, base)]
  const request = async route => {
    assert.match(route, /\/pulls\?/)
    return rows
  }
  const source = taskSource({ repo }, request, () => {})
  const found = []
  await assert.doesNotReject(async () => {
    for await (const task of source.pulls({ branch, base })) found.push(task)
  }, 'a stale PR must not interrupt discovery of current PRs')
  assert.deepEqual(found.map(({ number, head, base, kind }) => ({ number, head, base, kind })), [
    { number: 1, head: '1'.repeat(40), base, kind: 'pr' },
    { number: 3, head: '3'.repeat(40), base, kind: 'pr' }
  ])
})
