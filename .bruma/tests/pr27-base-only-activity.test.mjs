import test from 'node:test'
import assert from 'node:assert/strict'
import { activity } from '../../mac/executor/task-github.mjs'

test('PR27: changing only the PR base SHA changes repository activity', async () => {
  const projects = [{ repo: 'example/widget' }]
  const base = 'a'.repeat(40)
  const head = 'c'.repeat(40)
  let pullBase = 'b'.repeat(40)
  const request = async (route, { query }) => {
    const node = {
      number: 17, baseRefName: 'trunk', headRefOid: head, isDraft: false,
      updatedAt: '2025-01-01T00:00:00Z', labels: { nodes: [] }, comments: { nodes: [] },
      commits: { nodes: [{ commit: { oid: head, status: { contexts: [] } } }] }
    }
    if (/\bbaseRefOid\b/.test(query)) node.baseRefOid = pullBase
    return { data: { r0: {
      defaultBranchRef: { name: 'trunk', target: { oid: base, status: { contexts: [] } } },
      pullRequests: { pageInfo: { hasNextPage: false }, nodes: [node] }
    } } }
  }
  const stale = await activity(projects, request)
  const unchanged = await activity(projects, request)
  assert.deepEqual(unchanged, stale, 'unchanged GitHub data should produce stable activity')
  pullBase = base
  const current = await activity(projects, request)
  assert.notDeepEqual(current, stale, 'the PR became eligible without changing its head, timestamp, or default branch')
  assert.deepEqual(await activity(projects, request), current)
})
