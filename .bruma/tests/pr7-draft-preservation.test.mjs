import test from 'node:test'
import assert from 'node:assert/strict'

test('pr7 已有项目转为骨架时保留自定义阶段发布命令和核心路径', async () => {
  const { composeDraftProjectFile } = await import('../../mac/executor/project.ts')
  const { localConfig } = await import('../../mac/executor/local-projects.mjs')
  const { parse } = await import('yaml')
  assert.equal(typeof composeDraftProjectFile, 'function', '应提供保留已有配置的项目骨架生成能力')
  const previous = `description: old
integration: none
lanes:
  critical: [src/payments/**]
ci:
  stages:
    # keep existing quality gate
    quality: [npm run lint]
  check: [quality]
cd:
  merge: merge
  publish: ./release.sh
`
  const text = composeDraftProjectFile({ project: previous, description: 'updated', integration: 'full' })
  const raw = parse(text)
  assert.equal(raw.status, 'draft')
  assert.equal(raw.description, 'updated')
  assert.deepEqual(raw.lanes.critical, ['src/payments/**'])
  assert.deepEqual(raw.ci.stages.quality, ['npm run lint'])
  assert.deepEqual(raw.ci.check, ['quality'])
  assert.equal(raw.cd.merge, 'merge')
  assert.equal(raw.cd.publish, './release.sh')
  assert.match(text, /keep existing quality gate/)
  assert.ok(raw.ci.evaluate)
  const config = localConfig(text)
  assert.equal(config.draft, true)
  assert.equal(config.intendedIntegration, 'full')
  assert.equal(config.ci, undefined)
  assert.equal(config.cd, undefined)
})
