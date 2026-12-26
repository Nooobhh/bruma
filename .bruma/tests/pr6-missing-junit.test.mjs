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
      return { ...result, source: String(result.source) + '\nexport { setup, ref }\n' }
    }
  })
  try { return await import(url) } finally { hooks.deregister() }
}

test('PR6 首次评估缺少指定 JUnit 产物只自修一次且不保存无报告原件', { timeout: 30000 }, async t => {
  const { setup, ref } = await fixture()
  const f = setup(t)
  f.project.config.ci.evaluate.junit = '$OUT/pr6-never-emitted.xml'
  const outcome = await f.run()
  assert.equal(outcome.state, 'verify')
  assert.equal(f.inputs.length, 2)
  const repair = JSON.parse(f.inputs[1].repair)
  assert.match(repair.diagnostic, /JUnit/)
  assert.match(repair.diagnostic, /pr6-never-emitted\.xml/)
  assert.deepEqual(repair.cases, f.state.answer.cases)
  assert.equal(f.g('ls-remote', 'origin', ref), '')
  assert.equal(f.writes.some(([path]) => path === ref), false)
  assert.equal(f.writes.at(-1)[1].context, 'bruma/review')
  assert.equal(f.writes.at(-1)[1].state, 'error')
})
