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

test('PR6 TypeError 消息包含 expected 仍是运行错误而非断言失败', { timeout: 30000 }, async t => {
  const { setup, file, item, ref } = await fixture()
  const f = setup(t)
  const start = file.content.indexOf("test('value'")
  assert.notEqual(start, -1)
  const broken = { ...file, content: file.content.slice(0, start) + "test('value', () => { throw new TypeError('Expected an iterable fixture, received undefined') })\n" }
  f.state.answer = { files: [broken], cases: [item], gaps: [] }
  f.state.repaired = { files: [file], cases: [item], gaps: [] }
  const outcome = await f.run()
  assert.equal(f.inputs.length, 2, '错误文本中的 Expected 不是执行过断言的证据')
  assert.equal(outcome.state, 'success')
  const commit = f.g('ls-remote', 'origin', ref).split('\t')[0]
  assert.match(commit, /^[a-f0-9]{40}$/)
  assert.equal(f.g('show', `${commit}:${file.path}`).trim(), file.content.trim())
})
