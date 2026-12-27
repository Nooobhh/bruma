import test from 'node:test'
import assert from 'node:assert/strict'

test('pr7 仅 CD 骨架的补全提示不要求无关的 CI 或 JUnit 验证', async () => {
  const { composeDraftProjectFile } = await import('../../mac/executor/project.ts')
  const { localConfig, configHint } = await import('../../mac/executor/local-projects.mjs')
  const { parse } = await import('yaml')
  assert.equal(typeof composeDraftProjectFile, 'function', '应提供仅 CD 项目的骨架生成能力')
  assert.equal(typeof configHint, 'function', '应按目标接入方式提供补全提示')
  const text = composeDraftProjectFile({ description: '仅合并项目', integration: 'cd' })
  const raw = parse(text)
  assert.equal(raw.status, 'draft')
  assert.equal(raw.integration, 'cd')
  assert.ok(raw.cd)
  assert.equal(raw.ci, undefined)
  const config = localConfig(text)
  const hint = configHint({ configState: 'draft', intendedIntegration: config.intendedIntegration })
  assert.match(hint, /cd/i)
  assert.match(hint, /确认/)
  assert.doesNotMatch(hint, /JUnit|ci\.evaluate|ci\.stages/i, '仅 CD 项目没有需要验通的 CI 评估或 JUnit 输出')
})
