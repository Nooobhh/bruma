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

test('PR6 自修保留 cases 文案却将实际断言改为恒真时不得发布', { timeout: 30000 }, async t => {
  const { setup, file, item, ref } = await fixture()
  const f = setup(t)
  const broken = { ...file, content: file.content.replace('../../value.mjs', '../../missing-pr6-source.mjs') }
  assert.notEqual(broken.content, file.content)
  const start = file.content.indexOf("test('value'")
  assert.notEqual(start, -1)
  const weakened = { ...file, content: file.content.slice(0, start) + "import { strictEqual as pr6Equal } from 'node:assert'\ntest('value', () => { pr6Equal(value, value) })\n" }
  f.state.answer = { files: [broken], cases: [item], gaps: [] }
  f.state.repaired = { files: [weakened], cases: [item], gaps: [] }
  const outcome = await f.run()
  assert.equal(f.inputs.length, 2)
  assert.equal(outcome.state, 'verify', '不能只比较 cases 元数据而接受已被删除的实际预期')
  assert.equal(f.g('ls-remote', 'origin', ref), '')
  assert.equal(f.writes.some(([path]) => path === ref), false)
  assert.equal(f.writes.at(-1)[1].state, 'error')
})
