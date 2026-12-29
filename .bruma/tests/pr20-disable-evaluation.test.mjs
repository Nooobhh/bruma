import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { file, item } from '../../test/mac/ci-fixture.mjs'

test('PR20 删除评估模型后立即停止使用旧模型并允许重新配置', async t => {
  const { standaloneJudge } = await import('../../mac/executor/ci-plan.mjs')
  assert.equal(typeof standaloneJudge, 'function')
  const root = mkdtempSync(join(tmpdir(), 'bruma-pr20-disable-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settingsPath = join(root, 'executor.json')
  const envFile = join(root, 'jev.env')
  writeFileSync(envFile, '')
  writeFileSync(join(root, 'secrets.json'), JSON.stringify({ PR20_DISABLE_KEY: 'local-key' }), { mode: 0o600 })
  const initial = { mode: 'standalone', modelBaseURL: 'https://models.invalid', evaluate: [{ env: 'PR20_DISABLE_KEY', model: 'original' }] }
  writeFileSync(settingsPath, JSON.stringify(initial))
  const models = []
  const send = async (url, options) => {
    models.push(JSON.parse(options.body).model)
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ files: [file], cases: [item], gaps: [] }) } }] }) }
  }
  const judge = standaloneJudge(initial, { settingsPath, envFile, send })
  const input = { description: '', goal: '', diff: '', paths: [], dir: '.bruma/tests', examples: [], pr: 1 }
  await judge(input)
  writeFileSync(settingsPath, JSON.stringify({ ...initial, evaluate: [] }))
  await assert.rejects(judge(input))
  assert.deepEqual(models, ['original'], '清空模型后不能复用已经加载过的配置')
  writeFileSync(settingsPath, JSON.stringify({ mode: 'standalone', modelBaseURL: initial.modelBaseURL }))
  await assert.rejects(judge(input))
  assert.deepEqual(models, ['original'], '缺少 evaluate 时不能复用启动模型')
  writeFileSync(settingsPath, JSON.stringify({ ...initial, evaluate: [{ env: 'PR20_DISABLE_KEY', model: 'replacement' }] }))
  await judge(input)
  assert.deepEqual(models, ['original', 'replacement'])
})
