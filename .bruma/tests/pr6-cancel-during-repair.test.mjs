import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

async function fixture() {
  const url = new URL('../../test/mac/ci-plan.test.mjs', import.meta.url).href
  const stub = 'data:text/javascript,' + encodeURIComponent("export * from 'node:test'; export const test = () => {}; export default test")
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url && specifier === 'node:test') return { url: stub, shortCircuit: true }
      return next(specifier, context)
    },
    load(id, context, next) {
      const result = next(id, context)
      if (id !== url) return result
      return { ...result, source: String(result.source) + '\nexport { setup, file, item, ref }\n' }
    }
  })
  try { return await import(url) } finally { hooks.deregister() }
}

test('PR6 自修后的基线试跑期间 base 改变须取消且不推送旧原件', { timeout: 30000 }, async t => {
  const { setup, file, item, ref } = await fixture()
  const f = setup(t)
  const broken = { ...file, content: file.content.replace('../../value.mjs', '../../missing-pr6-source.mjs') }
  assert.notEqual(broken.content, file.content)
  f.state.answer = { files: [broken], cases: [item], gaps: [] }
  f.state.repaired = { files: [file], cases: [item], gaps: [] }
  let changed = false
  f.state.afterBox = () => {
    if (f.runs.length === 4) {
      changed = true
      f.task.base = 'c'.repeat(40)
    }
  }
  const outcome = await f.run()
  assert.equal(changed, true, '应实际进入修复后的基线试跑')
  assert.equal(f.inputs.length, 2)
  assert.equal(outcome.state, 'cancelled')
  assert.equal(f.g('ls-remote', 'origin', ref), '')
  assert.deepEqual(f.writes.map(([path, row]) => row.context ?? path), ['bruma/check'])
})
