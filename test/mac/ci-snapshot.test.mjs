import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { boxRun, EvalTestRunError, Unavailable, withSnapshot, matchCases, reportRows, fromFile } from '../../mac/executor/ci-snapshot.mjs'
import { assertionFailure, junitCases, junitResults } from '../../mac/executor/junit.ts'
import { digest, file, fixture, item } from './ci-fixture.mjs'

test('真实分叉合并和基线都从 HEAD 归档，主仓配置不进快照', async t => {
  const f = fixture(t), { task, g } = f
  const before = g('worktree', 'list')
  const box = async (entry, cwd, args, env) => {
    assert.deepEqual(args.slice(-2), ['--config', join(f.project.path, '.bruma/project.yml')])
    assert.equal(env.BRUMA_CONFIG_REVISION, f.project.revision)
    const sha = g('-C', cwd, 'rev-parse', 'HEAD')
    if (args[0] === 'eval') assert.equal(g('show', `${sha}:${file.path}`), file.content.trim())
    const exit = await f.box(entry, cwd, args, env)
    const result = JSON.parse(readFileSync(join(env.BRUMA_RUN_DIR, 'result.json')))
    assert.equal(result.head, sha)
    return exit
  }
  await withSnapshot(f, async tree => {
    assert.equal(g('show', '-s', '--format=%P', tree.merged), `${task.base} ${task.head}`)
    assert.equal(await boxRun({ ...f, box }, tree, tree.merged, ['test']), true)
    for (const parent of [tree.merged, task.base]) {
      const rows = await boxRun({ ...f, box }, tree, parent, ['eval'], [file])
      assert.equal(matchCases([item], rows)[0].state, parent === task.base ? 'failed' : 'passed')
    }
    await assert.rejects(tree.snapshot(tree.merged, [{ ...file, path: 'value.mjs' }]), /路径冲突/)
    f.put('.bruma/project.yml', 'changed')
    await assert.rejects(boxRun(f, tree, tree.merged, ['test']), /配置/)
  })
  assert.equal(g('worktree', 'list'), before)
  assert.equal(g('rev-parse', 'HEAD'), task.head)
  assert.equal(g('status', '--porcelain'), '')
})

test('真实 Node JUnit：只跑了其他文件的同名用例不能替选定测试通过', async t => {
  const f = fixture(t)
  f.g('switch', '-q', 'trunk')
  f.put('value.test.mjs', file.content.replace('../../value.mjs', './value.mjs'))
  f.task.base = f.commit('existing test')
  f.g('switch', '-q', 'author')
  f.publish()
  const source = JSON.parse(readFileSync(join(f.project.path, '.bruma/project.yml')))
  source.ci.stages.eval = ['node --test --test-reporter=junit value.test.mjs > "$OUT/eval.xml"']
  f.project.config.ci.stages.eval = source.ci.stages.eval
  f.project.revision = digest(JSON.stringify(source))
  f.put('.bruma/project.yml', JSON.stringify(source))
  const selected = { ...file, content: file.content.replace('value, 2', 'value, 3') }
  await withSnapshot(f, async tree => {
    const rows = await boxRun(f, tree, tree.merged, ['eval'], [selected])
    assert.equal(rows[0].state, 'passed')
    assert.throws(() => matchCases([item], rows), /来源|缺失/)
  })
})

test('拒绝缺失、串轮、错误阶段和校验不符的真实格式结果', async t => {
  const f = fixture(t)
  await withSnapshot(f, async tree => {
    for (const change of ['missing', 'head', 'steps', 'artifacts', 'digest']) {
      const box = async (...args) => {
        const code = await f.box(...args)
        const path = join(args[3].BRUMA_RUN_DIR, 'result.json')
        const result = JSON.parse(readFileSync(path))
        if (change === 'missing') rmSync(path)
        else {
          if (change === 'digest') result.artifacts[0].sha256 = 'old'
          else result[change] = []
          writeFileSync(path, JSON.stringify(result))
        }
        return code
      }
      await assert.rejects(boxRun({ ...f, box }, tree, tree.merged, ['eval'], [file]), /ENOENT|不符|缺少/)
    }
  })
})

test('检查期间换了 HEAD，不能用先前的成功结果放行', async t => {
  const f = fixture(t)
  await withSnapshot(f, async tree => {
    const box = async (...args) => {
      const code = await f.box(...args)
      await tree.run(['checkout', '--detach', 'HEAD^'])
      return code
    }
    await assert.rejects(boxRun({ ...f, box }, tree, tree.merged, ['test']), /HEAD 变动/)
  })
})

test('export-ignore 丢失实际测试文件时阻断', async t => {
  const f = fixture(t, { ignored: true })
  await assert.rejects(withSnapshot(f, tree => boxRun(f, tree, tree.merged, ['eval'], [file])), /归档/)
})

test('冲突阻断，不移动作者分支', async t => {
  const f = fixture(t, { conflict: true })
  const before = f.g('rev-parse', 'author')
  await assert.rejects(() => withSnapshot({ task: f.task, project: f.project, guard: f.guard }, async () => {}), /冲突/)
  assert.equal(f.g('rev-parse', 'author'), before)
})

test('缺报告、错误提交、重复和跳过用例均不放行', async t => {
  const f = fixture(t)
  await assert.rejects(() => withSnapshot({ task: f.task, project: f.project, guard: f.guard }, async tree => {
    await boxRun({ project: f.project, entry: f.entry, box: f.box, guard: f.guard }, tree, tree.merged, ['eval'], [{ ...file, content: file.content.replace('value', 'missing') }])
  }), /JUnit|用例|结果|BoxCI/)
  const row = { name: item.name, file: item.file, state: 'passed', detail: '' }
  assert.throws(() => matchCases([item], [row, { name: 'other', state: 'failed' }]), /无法归属/)
  assert.throws(() => matchCases([item, item], [row]), /重复/)
  assert.throws(() => matchCases([item], [{ ...row, state: 'invalid' }]), /未运行/)
})

test('JUnit 不匹配显示空报告或前五条实际来源和名称', async () => {
  const rows = await reportRows('<testsuite/>')
  assert.throws(() => matchCases([item], rows), /报告实际用例：空/)
  const actual = await reportRows(`<testsuite>${Array.from({ length: 6 }, (_, i) =>
    `<testcase classname="cls${i}" file="wrong${i}" name="${i ? 'other' + i : item.name}"/>`).join('')}</testsuite>`)
  assert.throws(() => matchCases([item], actual), error => error instanceof EvalTestRunError &&
    error.message.includes(`wrong0::${item.name}`) && /wrong4::other4/.test(error.message) && !/other5/.test(error.message))
  assert.throws(() => matchCases([item], [{ classname: item.file, name: 'another' }]), /::another/)
})

test('JUnit 将 Testing Library 查询不到或匹配多个元素识别为断言失败', async () => {
  const failures = [
    '<failure type="TestingLibraryElementError" message="Unable to find an element with the text: Save"/>',
    '<failure type="TestingLibraryElementError" message="Found multiple elements with the text: Save"/>',
    '<failure type="dom.TestingLibraryElementError"/>',
    '<failure message="TestingLibraryElementError: missing">at getByText</failure>',
    '<failure>TestingLibraryElementError: missing</failure>',
    '<failure type="testCodeFailure">[Error [ERR_TEST_FAILURE]: missing] {\n  cause: TestingLibraryElementError: missing\n}</failure>',
  ]
  const cases = failures.map((failure, i) => `<testcase classname="page.test.tsx" name="query ${i}">${failure}</testcase>`)
  const rows = await reportRows(`<testsuites><testsuite name="vitest">${cases.join('')}</testsuite></testsuites>`)
  assert.deepEqual(rows.map(row => row.state), failures.map(() => 'failed'))
})

test('JUnit 不把普通异常、堆栈中的 TestingLibraryElementError 或未运行的测试当作断言', async () => {
  for (const result of [
    ...['TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'Error', 'NotTestingLibraryElementError'].map(type =>
      `<failure type="${type}" message="TestingLibraryElementError: missing"/>`),
    '<failure message="Error: runtime">TestingLibraryElementError: missing</failure>',
    '<failure>TypeError: runtime\n    at TestingLibraryElementError (page.tsx:1)</failure>',
    '<failure>TestingLibraryElementErrorWrapper: runtime</failure>',
    '<failure type="testCodeFailure">cause: TypeError: runtime\n    cause: TestingLibraryElementError: missing</failure>',
    `<failure type="testCodeFailure">[Error [ERR_TEST_FAILURE]: runtime] {\n  cause:\n    TypeError: runtime {\n      cause: TestingLibraryElementError: missing\n    }\n}</failure>`,
    '<error type="TestingLibraryElementError"/>',
    '<skipped type="TestingLibraryElementError"/>',
  ]) {
    const xml = `<testsuite><testcase classname="page.test.tsx" name="query">${result}</testcase></testsuite>`
    assert.equal(assertionFailure(junitCases(xml)[0]), false, result)
    await assert.rejects(reportRows(xml), EvalTestRunError, result)
  }
})

test('Go testing 和 testify 断言可判，panic、编译错和普通异常不能作证', async () => {
  const report = (text, attrs = '') => reportRows(`<testsuite><testcase classname="pkg/pr1_test.go" name="TestValue"><failure ${attrs}>${text}</failure></testcase></testsuite>`)
  for (const text of ['pr1_test.go:12: value mismatch', 'expected 2', 'got 1, want 2', 'Error Trace: /src/pr1_test.go:7\nError: Not equal:', 'assert.Equal failed', 'require.NoError failed']) {
    assert.equal((await report(text, 'message="Failed"'))[0].state, 'failed', text)
  }
  for (const text of ['panic: expected something\n /src/pr1_test.go:12 +0x33', 'pr1_test.go:12:3: undefined: x', 'timeout']) {
    await assert.rejects(report(text), /无法确认断言/)
  }
  await assert.rejects(report('expected 2', 'type="TypeError"'), /无法确认断言/)
})

test('JUnit 以明确的 file 为准；无 file 时接受可定位的 classname，不认裸名或通用类名', () => {
  const xml = attrs => `<testsuite><testcase name="value" ${attrs}/></testsuite>`
  const run = attrs => matchCases([item], junitCases(xml(attrs)))[0]
  for (const attrs of [`file="./${item.file}"`, `file="/work/src/${item.file}" classname="test"`,
    `classname="${item.file}"`, 'classname=".bruma.tests.pr1-value.test"', 'classname=".bruma\\tests\\pr1-value.test.mjs"']) {
    assert.equal(run(attrs).file, item.file)
  }
  for (const attrs of ['', 'classname="test"', 'classname="pr1-value.test"', `classname="other/${item.file}"`,
    `file="other.mjs" classname="${item.file}"`]) assert.throws(() => run(attrs), /来源/)
  assert.deepEqual(junitResults(xml('file="x" classname="suite"')), [{ name: 'suite::value', state: 'passed', detail: '' }])
})

test('Node 多文件无 file：仅接受快照中恰好选定的文件集合', async t => {
  const f = fixture(t)
  const second = { path: '.bruma/tests/pr1-second.test.mjs', content: file.content.replace("test('value'", "test('second'") }
  await withSnapshot(f, async tree => {
    const rows = await boxRun(f, tree, tree.merged, ['eval'], [file, second])
    assert.deepEqual(matchCases([item, { ...item, name: 'second', file: second.path }], rows).map(r => r.state), ['passed', 'passed'])
    const existing = await tree.snapshot(tree.merged, [second])
    const mixed = await boxRun(f, tree, existing, ['eval'], [file])
    assert.throws(() => matchCases([item], mixed), /来源/)
  })
})

test('真实 Vitest 和 Node 原生 reporter 区分异常与断言并保留文件级原因', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'junit-real-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'node.test.mjs')
  writeFileSync(path, `import test from 'node:test'; import assert from 'node:assert/strict'; test('runtime',()=>{throw new TypeError('Expected int')}); test('assertion',()=>assert.equal(1,2))`)
  const child = (await import('node:child_process')).spawnSync(process.execPath,
    ['--test', '--test-reporter=junit', path], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } })
  const output = child.stdout
  assert.equal(child.status, 1)
  await assert.rejects(reportRows(output), EvalTestRunError)
  const assertionOnly = output.replace(/<testcase name="runtime"[\s\S]*?<\/testcase>/, '')
  const rows = await reportRows(assertionOnly)
  assert.equal(rows[0].type, 'testCodeFailure')
  assert.equal(rows[0].state, 'failed')
  for (const [name, xml] of [
    ['Vitest syntax', `<?xml version="1.0" encoding="UTF-8" ?><testsuites name="vitest tests" tests="1" failures="1" errors="0"><testsuite name=".bruma/tests/pr1_demo.test.js" tests="1" failures="1" errors="0"><testcase classname=".bruma/tests/pr1_demo.test.js" name=".bruma/tests/pr1_demo.test.js" time="0"><failure message="Parse failure: Unexpected token" type="Error">Parse failure: Unexpected token</failure></testcase></testsuite></testsuites>`],
    ['Vitest TypeError', '<testsuite><testcase classname=".bruma/tests/pr1_demo.test.js" name="runtime"><failure message="Expected int" type="TypeError">TypeError: Expected int</failure></testcase></testsuite>'],
    ['pytest collection', `<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests"><testsuite name="pytest" errors="1" failures="0" tests="1"><testcase classname="" name=".bruma.tests.test_pr1_demo" time="0"><error message="collection failure">ImportError while importing test module\n.bruma/tests/test_pr1_demo.py:1: in &lt;module&gt;\n    from value import added\nE   ImportError: cannot import name 'added' from 'value' (/tmp/value.py)</error></testcase></testsuite></testsuites>`],
    ['pytest KeyError', `<testsuites name="pytest tests"><testsuite name="pytest" errors="0" failures="1" tests="1"><testcase classname=".bruma.tests.test_pr1_demo" name="test_value" time="0"><failure message="KeyError: 'value'">def test_value():\n&gt; assert {}['value']\nE KeyError: 'value'</failure></testcase></testsuite></testsuites>`],
    ['pytest fixture', `<testsuites name="pytest tests"><testsuite name="pytest" errors="1" failures="0" tests="1"><testcase classname=".bruma.tests.test_pr1_demo" name="test_value" time="0"><error message="failed on setup with fixture">fixture setup failed</error></testcase></testsuite></testsuites>`],
  ]) {
    await assert.rejects(reportRows(xml), error => error instanceof EvalTestRunError && !!error.diagnostic, name)
  }
  const nestedXml = `<?xml version="1.0" encoding="UTF-8" ?><testsuites name="vitest tests"><testsuite name=".bruma/tests/pr1_demo.test.js"><testcase classname=".bruma/tests/pr1_demo.test.js" name="group &gt; nested" time="0"/></testsuite></testsuites>`
  const nested = (await reportRows(nestedXml, 'cd web && vitest run'))[0]
  assert.equal(nested.classname, 'web/.bruma/tests/pr1_demo.test.js')
  assert.equal(fromFile(nested, 'web/.bruma/tests/pr1_demo.test.js'), true)
  assert.equal(fromFile(nested, '.bruma/tests/pr1_demo.test.js'), false)
  const absoluteSibling = (await reportRows(`<testsuite><testcase classname="/repo/admin/.bruma/tests/pr1_demo.test.js" name="${item.name}"/></testsuite>`, 'cd web && vitest run'))[0]
  assert.equal(fromFile(absoluteSibling, item.file), false)
  const explicitRelative = (await reportRows(`<testsuite><testcase file=".bruma/tests/pr1_demo.test.js" classname=".bruma/tests/pr1_demo.test.js" name="${item.name}"/></testsuite>`, 'cd frontend && vitest run'))[0]
  assert.equal(explicitRelative.file, 'frontend/.bruma/tests/pr1_demo.test.js')
  assert.equal(fromFile(explicitRelative, 'frontend/.bruma/tests/pr1_demo.test.js'), true)
  assert.equal(fromFile(explicitRelative, item.file), false)
  for (const [path, classname] of [['tests/eval/test_pr1_demo.py', 'tests.eval.test_pr1_demo'], ['.bruma/tests/test_pr1_demo.py', '.bruma.tests.test_pr1_demo']]) {
    assert.equal(fromFile({ classname, name: 'test_value' }, path), true)
    assert.equal(fromFile({ classname: `${classname}.TestValue`, name: 'test_value' }, path), true)
  }
})

test('JUnit 运行时错误不因 Expected 关键词被误判为断言失败' , async t => {
  const f = fixture(t)
  const broken = { ...file, content: file.content.replace("test('value'", "test('value', () => { throw new TypeError('Expected an iterable') })\n//") }
  await assert.rejects(() => withSnapshot(f, async tree => boxRun(f, tree, tree.merged, ['eval'], [broken])), EvalTestRunError)
})

test('多步骤 eval 允许无 OUT 的准备步骤后匹配最后一步 Node JUnit', async t => {
  const f = fixture(t)
  const source = JSON.parse(readFileSync(join(f.project.path, '.bruma/project.yml')))
  source.ci.stages.eval = ['test -f value.mjs', 'node --test --test-reporter=junit .bruma/tests/*.mjs > "$OUT/eval.xml"']
  f.project.config.ci.stages.eval = source.ci.stages.eval
  f.project.revision = digest(JSON.stringify(source))
  f.put('.bruma/project.yml', JSON.stringify(source))
  await withSnapshot(f, async tree => {
    const rows = await boxRun(f, tree, tree.merged, ['eval'], [file])
    assert.equal(matchCases([item], rows)[0].state, 'passed')
  })
})

test('BoxCI 75 视为暂不可用，不伪造通过', async t => {
  const f = fixture(t)
  const unavailable = { ...f, box: async () => 75 }
  await assert.rejects(() => withSnapshot({ task: f.task, project: f.project, guard: f.guard }, async tree =>
    boxRun({ project: f.project, entry: f.entry, box: unavailable.box, guard: f.guard }, tree, tree.merged, ['test'])), Unavailable)
})
