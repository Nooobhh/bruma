import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { file, item } from '../../test/mac/ci-fixture.mjs'

test('PR20 清空模型地址并移除本机密钥后不复用旧文件配置', async t => {
  const { standaloneJudge } = await import('../../mac/executor/ci-plan.mjs')
  assert.equal(typeof standaloneJudge, 'function')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr20-clear-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settingsPath = join(root, 'executor.json')
  const secretsPath = join(root, 'secrets.json')
  const envFile = join(root, 'jev.env')
  const account = 'PR20_CLEAR_MODEL_KEY'
  for (const name of ['JEV_BASE_URL', account]) {
    const before = process.env[name]
    delete process.env[name]
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before })
  }
  writeFileSync(envFile, 'JEV_BASE_URL=https://legacy.invalid\nPR20_CLEAR_MODEL_KEY=legacy-key\n')
  const initial = { mode: 'standalone', modelBaseURL: 'https://configured.invalid', evaluate: [{ env: account, model: 'model-clear' }] }
  writeFileSync(settingsPath, JSON.stringify(initial))
  writeFileSync(secretsPath, JSON.stringify({ [account]: 'local-key' }), { mode: 0o600 })
  const calls = []
  const send = async (url, options) => {
    calls.push([String(url), options.headers.Authorization])
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ files: [file], cases: [item], gaps: [] }) } }] }) }
  }
  const judge = standaloneJudge(initial, { settingsPath, envFile, modelEnv: { JEV_BASE_URL: 'https://configured.invalid' }, send })
  const input = { description: '', goal: '', diff: '', paths: [], dir: '.bruma/tests', examples: [], pr: 1 }
  await judge(input)
  writeFileSync(settingsPath, JSON.stringify({ ...initial, modelBaseURL: '' }))
  rmSync(secretsPath)
  await judge(input)
  process.env.JEV_BASE_URL = 'https://environment.invalid'
  process.env[account] = 'environment-key'
  await judge(input)
  writeFileSync(secretsPath, JSON.stringify({ [account]: 'replacement-key' }), { mode: 0o600 })
  await judge(input)
  assert.deepEqual(calls, [
    ['https://configured.invalid/v1/chat/completions', 'Bearer local-key'],
    ['https://legacy.invalid/v1/chat/completions', 'Bearer legacy-key'],
    ['https://environment.invalid/v1/chat/completions', 'Bearer environment-key'],
    ['https://environment.invalid/v1/chat/completions', 'Bearer replacement-key']
  ])
})
