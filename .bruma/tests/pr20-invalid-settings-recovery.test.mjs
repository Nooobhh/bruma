import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { file, item } from '../../test/mac/ci-fixture.mjs'

test('PR20 配置或密钥文件损坏时停止评估并在修复后自动恢复', async t => {
  const { standaloneJudge } = await import('../../mac/executor/ci-plan.mjs')
  assert.equal(typeof standaloneJudge, 'function')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr20-recovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settingsPath = join(root, 'executor.json')
  const secretsPath = join(root, 'secrets.json')
  const envFile = join(root, 'jev.env')
  writeFileSync(envFile, '')
  const settings = { mode: 'standalone', modelBaseURL: 'https://recovery.invalid', evaluate: [{ env: 'PR20_RECOVERY_KEY', model: 'recovery-model' }] }
  const saveSettings = () => writeFileSync(settingsPath, JSON.stringify(settings))
  const saveSecret = value => writeFileSync(secretsPath, JSON.stringify({ PR20_RECOVERY_KEY: value }), { mode: 0o600 })
  saveSettings()
  saveSecret('original-key')
  const calls = []
  const send = async (url, options) => {
    calls.push(options.headers.Authorization)
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ files: [file], cases: [item], gaps: [] }) } }] }) }
  }
  const judge = standaloneJudge(settings, { settingsPath, envFile, modelEnv: { PR20_RECOVERY_KEY: 'fallback-key' }, send })
  const input = { description: '', goal: '', diff: '', paths: [], dir: '.bruma/tests', examples: [], pr: 1 }
  await judge(input)
  for (const bad of ['{"PR20_RECOVERY_KEY":"private-fragment', 'null', '[]', '{"PR20_RECOVERY_KEY":123}']) {
    writeFileSync(secretsPath, bad)
    await assert.rejects(judge(input), error => {
      assert.match(error.message, /secrets\.json/)
      assert.doesNotMatch(error.message, /private-fragment|original-key|fallback-key/)
      return true
    })
    assert.equal(calls.length, 1, '密钥文件损坏时不能继续发送请求')
  }
  saveSecret('repaired-key')
  for (const bad of ['{"modelBaseURL":"unfinished', 'null', '[]']) {
    writeFileSync(settingsPath, bad)
    await assert.rejects(judge(input), /executor\.json/)
    assert.equal(calls.length, 1, '配置文件损坏时不能沿用启动快照')
  }
  saveSettings()
  await judge(input)
  assert.deepEqual(calls, ['Bearer original-key', 'Bearer repaired-key'])
})
