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

test('PR6 自修从错误 import 变成语法错误时不再重试也不推送', { timeout: 30000 }, async t => {
  const { setup, file, item, ref } = await fixture()
  const f = setup(t)
  const first = { ...file, content: file.content.replace('../../value.mjs', '../../missing-pr6-source.mjs') }
  assert.notEqual(first.content, file.content)
  const second = { ...file, content: file.content + '\nconst unfinishedPr6 = (\n' }
  f.state.answer = { files: [first], cases: [item], gaps: [] }
  f.state.repaired = { files: [second], cases: [item], gaps: [] }
  const outcome = await f.run()
  assert.equal(outcome.state, 'verify')
  assert.equal(f.inputs.length, 2)
  assert.deepEqual(JSON.parse(f.inputs[1].repair).files, [first])
  assert.equal(f.runs.length, 3, '常规检查、首次合并试跑、修复后合并试跑各一次')
  assert.equal(f.g('ls-remote', 'origin', ref), '')
  assert.equal(f.writes.some(([path]) => path === ref), false)
  assert.deepEqual(f.writes.map(([, row]) => [row.context, row.state]), [['bruma/check', 'success'], ['bruma/review', 'error']])
})
