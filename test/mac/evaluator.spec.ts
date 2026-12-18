import { describe, expect, it } from 'vitest'
import { parseEvaluatorReply } from '../../mac/executor/evaluator.ts'
import { evaluationModels, modelJudge } from '../../mac/executor/judge.ts'
import { junitResults } from '../../mac/executor/junit.ts'
import { parseSettings } from '../../mac/hooks/settings.mjs'

describe('independent evaluator', () => {
  it('accepts only PR-named tests under the configured directory with scenarios', () => {
    const said = JSON.stringify({
      files: [
        { path: 'tests/eval/test_pr19_login.spec.ts', content: 'test(...)' },
        { path: 'tests/other/test_pr19_bad.spec.ts', content: 'test(...)' },
        { path: 'tests/eval/test_old.spec.ts', content: 'test(...)' },
      ],
      cases: [
        { file: 'tests/eval/test_pr19_login.spec.ts', name: 'login', kind: 'acceptance', scenario: 'valid user logs in', expect: 'session returned', goalRelated: true },
        { file: 'tests/eval/test_pr19_login.spec.ts', name: 'missing scenario', kind: 'suspect', scenario: '', expect: 'error' },
      ], gaps: ['missing logout test'],
    })
    expect(parseEvaluatorReply(said, 'tests/eval', 19)).toEqual({
      files: [{ path: 'tests/eval/test_pr19_login.spec.ts', content: 'test(...)' }],
      cases: [{ file: 'tests/eval/test_pr19_login.spec.ts', name: 'login', kind: 'acceptance', scenario: 'valid user logs in', expect: 'session returned', goalRelated: true }],
      gaps: ['missing logout test'],
    })
  })

  it('requires a configured model credential and has no tool interface', async () => {
    const config = evaluationModels({ evaluate: [{ env: 'EVAL_KEY', model: 'independent-model' }] },
      { JEV_BASE_URL: 'https://model.invalid', EVAL_KEY: 'fake-secret' }, '/absent')
    let request: any
    const judge = modelJudge(config, async (url, init) => {
      request = { url, ...init }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ files: [{ path: 'tests/eval/test_pr19_ping.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr19_ping.spec.ts', name: 'ping', kind: 'acceptance', scenario: 'ping', expect: '200' }], gaps: [] }) } }] }), { status: 200 })
    })
    expect(await judge({ goal: 'goal', diff: 'diff', description: 'app', paths: [], dir: 'tests/eval', examples: [], pr: 19 })).toContain('files')
    expect(request.url).toBe('https://model.invalid/v1/chat/completions')
    expect(JSON.parse(request.body).messages).toHaveLength(2)
    expect(JSON.parse(request.body)).not.toHaveProperty('tools')
    expect(() => evaluationModels({}, { JEV_BASE_URL: 'https://model.invalid' }, '/absent')).toThrow('at least one evaluate model')
  })

  it('continues to the next configured model when a response contains no usable tests', async () => {
    const config = { baseUrl: 'https://model.invalid', models: [{ model: 'empty', apiKey: 'a' }, { model: 'usable', apiKey: 'b' }] }
    const requested: string[] = []
    const judge = modelJudge(config, async (_url, init) => {
      const model = JSON.parse(String(init?.body)).model
      requested.push(model)
      const content = model === 'empty' ? '{"files":[],"cases":[],"gaps":[]}' : JSON.stringify({ files: [{ path: 'tests/eval/test_pr19_login.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr19_login.spec.ts', name: 'login', kind: 'acceptance', scenario: 'login', expect: 'ok' }], gaps: [] })
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 })
    })
    const result = await judge({ goal: 'goal', diff: 'diff', description: 'app', paths: [], dir: 'tests/eval', examples: [], pr: 19 })
    expect(requested).toEqual(['empty', 'usable'])
    expect(result).toContain('login')
  })

  it('merges usable tests from every configured model', async () => {
    const config = { baseUrl: 'https://model.invalid', models: [{ model: 'one', apiKey: 'a' }, { model: 'two', apiKey: 'b' }] }
    const requested: string[] = []
    const judge = modelJudge(config, async (_url, init) => {
      const model = JSON.parse(String(init?.body)).model
      requested.push(model)
      const name = model === 'one' ? 'login' : 'logout'
      const path = 'tests/eval/test_pr19_' + name + '.spec.ts'
      const content = JSON.stringify({ files: [{ path, content: 'test(1)' }], cases: [{ file: path, name, kind: 'acceptance', scenario: name, expect: 'ok' }], gaps: [] })
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 })
    })
    const result = await judge({ goal: 'goal', diff: 'diff', description: 'app', paths: [], dir: 'tests/eval', examples: [], pr: 19 })
    expect(requested).toEqual(['one', 'two'])
    expect(result).toContain('login')
    expect(result).toContain('logout')
  })

  it.each([
    ['different generated content', (test: string) => `test('${test}', () => {})`],
    ['different cases in the same source', () => 'test cases are shared'],
  ])('rejects %s at the same file path', async (_description, sourceFor) => {
    const config = { baseUrl: 'https://model.invalid', models: [{ model: 'one', apiKey: 'a' }, { model: 'two', apiKey: 'b' }] }
    const judge = modelJudge(config, async (_url, init) => {
      const model = JSON.parse(String(init?.body)).model
      const test = model === 'one' ? 'login' : 'logout'
      const source = sourceFor(test)
      const content = JSON.stringify({ files: [{ path: 'tests/eval/test_pr19_auth.spec.ts', content: source }], cases: [{ file: 'tests/eval/test_pr19_auth.spec.ts', name: test, kind: 'acceptance', scenario: test, expect: 'works' }], gaps: [] })
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 })
    })

    await expect(judge({ goal: 'goal', diff: 'diff', description: 'app', paths: [], dir: 'tests/eval', examples: [], pr: 19 }))
      .rejects.toThrow(/Conflicting evaluator test (file|cases)/)
  })

  it('passes models through the production executor settings parser', () => {
    const settings = parseSettings({ evaluate: [{ env: 'EVAL_KEY', model: 'independent-model', reasoning: true }] })
    expect(evaluationModels(settings, { JEV_BASE_URL: 'https://model.invalid', EVAL_KEY: 'fake-secret' }, '/absent').models)
      .toEqual([{ model: 'independent-model', apiKey: 'fake-secret', reasoning: true }])
  })

  it('classifies assertion failures and non-runnable cases from JUnit', () => {
    const xml = '<testsuite><testcase classname="suite" name="works"/><testcase classname="suite" name="wrong"><failure>expected true</failure></testcase><testcase classname="suite" name="broken"><error>import failed</error></testcase></testsuite>'
    expect(junitResults(xml)).toEqual([
      { name: 'suite::works', state: 'passed', detail: '' },
      { name: 'suite::wrong', state: 'failed', detail: 'expected true' },
      { name: 'suite::broken', state: 'invalid', detail: 'import failed' },
    ])
    expect(() => junitResults('<testsuite/>')).toThrow('no testcase')
  })

  it('parses quoted delimiters and full-path JUnit classnames without losing assertion failures', () => {
    const xml = `<testsuite><testcase classname="tests/eval/test_pr7_login.spec.ts" name="login"><failure message="author's &gt; expected value"/></testcase></testsuite>`
    expect(junitResults(xml)).toEqual([{ name: 'tests/eval/test_pr7_login.spec.ts::login', state: 'failed', detail: "author's > expected value" }])
  })
})
