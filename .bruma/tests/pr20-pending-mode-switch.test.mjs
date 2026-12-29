import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { file, item } from '../../test/mac/ci-fixture.mjs'

test('PR20 等待重启切换中台模式时独立 Worker 不提前采用中台评估配置', async t => {
  const { standaloneJudge } = await import('../../mac/executor/ci-plan.mjs')
  assert.equal(typeof standaloneJudge, 'function')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr20-mode-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settingsPath = join(root, 'executor.json')
  const envFile = join(root, 'jev.env')
  writeFileSync(envFile, '')
  writeFileSync(join(root, 'secrets.json'), JSON.stringify({ PR20_LOCAL_KEY: 'local-fixture', PR20_HUB_KEY: 'hub-fixture' }), { mode: 0o600 })
  const initial = { mode: 'standalone', worker: 'local', host: 'mac', modelBaseURL: 'https://local.invalid', evaluate: [{ env: 'PR20_LOCAL_KEY', model: 'local-model' }] }
  writeFileSync(settingsPath, JSON.stringify(initial))
  const calls = []
  const send = async (url, options) => {
    calls.push([String(url), JSON.parse(options.body).model])
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ files: [file], cases: [item], gaps: [] }) } }] }) }
  }
  const judge = standaloneJudge(initial, { settingsPath, envFile, send })
  const input = { description: '', goal: '', diff: '', paths: [], dir: '.bruma/tests', examples: [], pr: 1 }
  await judge(input)
  assert.deepEqual(calls, [['https://local.invalid/v1/chat/completions', 'local-model']])
  writeFileSync(settingsPath, JSON.stringify({ ...initial, mode: 'hub', hub: 'https://hub.invalid', modelBaseURL: 'https://hub-model.invalid', evaluate: [{ env: 'PR20_HUB_KEY', model: 'hub-model' }] }))
  const result = await Promise.allSettled([judge(input)])
  assert.ok(calls.length === 1 || calls.length === 2, '一次评估最多发送一个请求')
  if (calls.length === 1) {
    assert.equal(result[0].status, 'rejected', '若暂停评估应明确返回错误')
  } else {
    assert.deepEqual(calls[1], calls[0], '重启前只能继续使用独立模式配置，不能提前应用中台配置')
  }
  writeFileSync(settingsPath, JSON.stringify(initial))
  await judge(input)
  assert.deepEqual(calls.at(-1), calls[0])
})
