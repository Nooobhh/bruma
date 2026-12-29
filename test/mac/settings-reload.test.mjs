import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { standaloneJudge } from '../../mac/executor/ci-plan.mjs'
import { file, item } from './ci-fixture.mjs'

const input = { description: '', goal: '', diff: '', paths: [], dir: '.bruma/tests', examples: [], pr: 1 }
const content = JSON.stringify({ files: [file], cases: [item], gaps: [] })
const response = { ok: true, json: async () => ({ choices: [{ message: { content } }] }) }

test('同一执行方的每次评估重读模型和密钥，在途请求不受影响', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-settings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settingsPath = join(root, 'executor.json'), envFile = join(root, 'jev.env'), secrets = join(root, 'secrets.json')
  const save = (modelBaseURL, model, env = 'TEST_EVAL_KEY') => writeFileSync(settingsPath, JSON.stringify({ modelBaseURL, evaluate: [{ env, model }] }))
  const before = process.env.JEV_BASE_URL
  delete process.env.JEV_BASE_URL
  t.after(() => { if (before === undefined) delete process.env.JEV_BASE_URL; else process.env.JEV_BASE_URL = before })
  writeFileSync(envFile, 'JEV_BASE_URL=https://legacy.invalid\nTEST_NEXT_KEY=legacy\n')
  const calls = []
  const pending = Promise.withResolvers()
  const send = async (url, options) => {
    calls.push([url, JSON.parse(options.body).model, options.headers.Authorization])
    return calls.length === 1 ? pending.promise : response
  }
  const modelEnv = { TEST_EVAL_KEY: 'inherited', JEV_BASE_URL: 'https://startup.invalid' }
  const judge = standaloneJudge({ modelBaseURL: 'https://startup.invalid' }, { settingsPath, modelEnv, envFile, send })
  save('https://one.invalid', 'first')
  const first = judge(input)
  save('https://two.invalid', 'second')
  writeFileSync(secrets, '{"TEST_EVAL_KEY":"local"}', { mode: 0o600 })
  await judge(input)
  writeFileSync(secrets, '{"TEST_EVAL_KEY":"rotated"}')
  process.env.JEV_BASE_URL = 'https://env.invalid'
  save('', 'second')
  await judge(input)
  pending.resolve(response)
  await first
  delete process.env.JEV_BASE_URL
  delete modelEnv.JEV_BASE_URL
  rmSync(secrets)
  save('', 'third', 'TEST_NEXT_KEY')
  await judge(input)
  assert.deepEqual(calls, [
    ['https://one.invalid/v1/chat/completions', 'first', 'Bearer inherited'],
    ['https://two.invalid/v1/chat/completions', 'second', 'Bearer local'],
    ['https://env.invalid/v1/chat/completions', 'second', 'Bearer rotated'],
    ['https://legacy.invalid/v1/chat/completions', 'third', 'Bearer legacy'],
  ])
  for (const bad of ['{"TEST_NEXT_KEY":"private', '[]', 'null', '{"TEST_NEXT_KEY":42}']) {
    writeFileSync(secrets, bad, { mode: 0o600 })
    await assert.rejects(judge(input), error => /secrets.json/.test(error.message) && !error.message.includes('private'))
  }
  assert.equal(calls.length, 4)
  const memory = standaloneJudge({ evaluate: [{ env: 'TEST_EVAL_KEY', model: 'memory' }] },
    { modelEnv: { ...modelEnv, JEV_BASE_URL: 'https://memory.invalid' }, envFile, send })
  await memory(input)
  assert.deepEqual(calls.at(-1), ['https://memory.invalid/v1/chat/completions', 'memory', 'Bearer inherited'])
})
