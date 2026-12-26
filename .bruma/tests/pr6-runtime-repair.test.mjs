import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// 复用已有的临时 Git 仓库、BoxCI 和评估模型夹具，不注册原测试文件中的用例。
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

test('PR6 非断言运行时错误修复后才推送可执行原件', { timeout: 30000 }, async t => {
  const { setup, file, item, ref } = await fixture()
  const f = setup(t)
  const start = file.content.indexOf("test('value'")
  assert.notEqual(start, -1)
  const broken = { ...file, content: file.content.slice(0, start) + "test('value', () => { throw new TypeError('fixture input is not iterable') })\n" }
  f.state.answer = { files: [broken], cases: [item], gaps: [] }
  f.state.repaired = { files: [file], cases: [item], gaps: [] }
  const publishedDuringRun = []
  f.state.afterBox = () => publishedDuringRun.push(f.writes.some(([path]) => path === ref))
  const outcome = await f.run()
  assert.equal(outcome.state, 'success')
  assert.equal(f.inputs.length, 2)
  const { repair, ...originalInput } = f.inputs[1]
  assert.deepEqual(originalInput, f.inputs[0])
  const request = JSON.parse(repair)
  assert.deepEqual(request.files, [broken])
  assert.deepEqual(request.cases, [item])
  assert.match(request.diagnostic, /fixture input is not iterable|TypeError/)
  assert.deepEqual(publishedDuringRun, [false, false, false, false])
  assert.equal(f.writes.filter(([path]) => path === ref).length, 1)
  const commit = f.g('ls-remote', 'origin', ref).split('\t')[0]
  assert.match(commit, /^[a-f0-9]{40}$/)
  assert.equal(f.g('show', `${commit}:${file.path}`).trim(), file.content.trim())
})
