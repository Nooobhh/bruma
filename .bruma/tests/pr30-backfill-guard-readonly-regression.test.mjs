import assert from 'node:assert/strict'
import test from 'node:test'
import { verdict } from '../../mac/hooks/guard.mjs'

test('PR30 guard 不应因普通查询或文件路径含 backfill 而误判为人工授权', () => {
  const commands = [
    'bruma worker cicd status --json',
    'bruma project list --json',
    'git status --short',
    'git log -1 --grep=backfill',
    'cat docs/backfill.md',
    'node --test test/mac/backfill.test.mjs'
  ]
  for (const command of commands) {
    assert.equal(verdict(command, '/work', () => false), null, `非确认操作不应被拦截：${command}`)
  }
})
