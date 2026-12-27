import test from 'node:test'
import assert from 'node:assert/strict'

test('pr7 独立模式 Hook 区分人工确认与正常查询起草', async () => {
  const { verdict } = await import('../../mac/hooks/guard.mjs')
  const standalone = Object.assign(() => null, { standalone: true })
  for (const command of ['bruma project confirm', 'bruma --json project confirm /projects/demo', 'node /opt/bruma/bin/bruma.mjs project confirm /projects/demo', 'bruma project register /projects/demo --integration full']) {
    const reason = verdict(command, '/projects/demo', standalone)
    assert.equal(typeof reason, 'string', command)
    assert.match(reason, /用户|人工/, command)
  }
  for (const command of ['bruma project list --json', 'bruma project register /projects/demo --draft --integration ci', 'printf "bruma project confirm"']) {
    assert.equal(verdict(command, '/projects/demo', standalone), null, command)
  }
})
