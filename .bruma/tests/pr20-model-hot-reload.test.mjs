import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { file, item } from '../../test/mac/ci-fixture.mjs'

test('PR20 同一独立 Worker 的新评估读取最新配置且不改变在途请求', async t => {
  const { standaloneJudge } = await import('../../mac/executor/ci-plan.mjs')
  assert.equal(typeof standaloneJudge, 'function', '独立 Worker 应提供按评估读取配置的 judge')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr20-model-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settingsPath = join(root, 'executor.json')
  const secretsPath = join(root, 'secrets.json')
  const envFile = join(root, 'jev.env')
  writeFileSync(envFile, '')
  const save = (address, model, account, key) => {
    writeFileSync(settingsPath, JSON.stringify({ mode: 'standalone', worker: 'local', host: 'mac', modelBaseURL: address, evaluate: [{ env: account, model }] }))
    writeFileSync(secretsPath, JSON.stringify({ [account]: key }), { mode: 0o600 })
  }
  save('https://first.invalid', 'model-first', 'PR20_FIRST_KEY', 'first-local')
  const calls = []
  let release
  const pending = new Promise(resolve => { release = resolve })
  const response = () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ files: [file], cases: [item], gaps: [] }) } }] }) })
  const send = async (url, options) => {
    calls.push({ url: String(url), options })
    if (calls.length === 1) await pending
    return response()
  }
  const judge = standaloneJudge({ mode: 'standalone', modelBaseURL: 'https://startup.invalid', evaluate: [{ env: 'PR20_FIRST_KEY', model: 'startup' }] }, { settingsPath, envFile, modelEnv: { PR20_FIRST_KEY: 'startup-key' }, send })
  const input = { description: '', goal: '', diff: '', paths: [], dir: '.bruma/tests', examples: [], pr: 1 }
  const first = judge(input)
  try {
    assert.equal(calls.length, 1, '第一次评估应已发出请求')
    save('https://second.invalid', 'model-second', 'PR20_SECOND_KEY', 'second-local')
    await judge(input)
    writeFileSync(secretsPath, JSON.stringify({ PR20_SECOND_KEY: 'rotated-local' }))
    await judge(input)
    assert.equal(calls.length, 3)
    assert.deepEqual(calls.map(({ url, options }) => [url, JSON.parse(options.body).model, options.headers.Authorization]), [
      ['https://first.invalid/v1/chat/completions', 'model-first', 'Bearer first-local'],
      ['https://second.invalid/v1/chat/completions', 'model-second', 'Bearer second-local'],
      ['https://second.invalid/v1/chat/completions', 'model-second', 'Bearer rotated-local']
    ])
  } finally {
    release()
    await first
  }
})
