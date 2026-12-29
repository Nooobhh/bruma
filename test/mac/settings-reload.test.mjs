import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { standaloneJudge } from '../../mac/executor/ci-plan.mjs'
import { file, item } from './ci-fixture.mjs'

const input = { description: '', goal: '', diff: '', paths: [], dir: '.bruma/tests', examples: [], pr: 1 }
const content = JSON.stringify({ files: [file], cases: [item], gaps: [] })
const response = { ok: true, json: async () => ({ choices: [{ message: { content } }] }) }

test('同一执行方的每次评估重读模型和密钥，在途请求不受影响', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-settings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settingsPath = join(root, 'executor.json'), envFile = join(root, 'jev.env'), secrets = join(root, 'secrets.json')
  const save = (modelBaseURL, model, env = 'TEST_EVAL_KEY') => writeFileSync(settingsPath, JSON.stringify({ modelBaseURL, evaluate: [{ env, model }] }))
  const before = process.env.JEV_BASE_URL
  delete process.env.JEV_BASE_URL
  t.after(() => { if (before === undefined) delete process.env.JEV_BASE_URL; else process.env.JEV_BASE_URL = before })
  writeFileSync(envFile, 'JEV_BASE_URL=https://legacy.invalid\nTEST_NEXT_KEY=legacy\n')
  const calls = []
  const pending = Promise.withResolvers()
  const send = async (url, options) => {
    calls.push([url, JSON.parse(options.body).model, options.headers.Authorization])
    return calls.length === 1 ? pending.promise : response
  }
  const modelEnv = { TEST_EVAL_KEY: 'inherited', JEV_BASE_URL: 'https://startup.invalid' }
  const judge = standaloneJudge({ modelBaseURL: 'https://startup.invalid' }, { settingsPath, modelEnv, envFile, send })
  save('https://one.invalid', 'first')
  const first = judge(input)
  save('https://two.invalid', 'second')
  writeFileSync(secrets, '{"TEST_EVAL_KEY":"local"}', { mode: 0o600 })
  await judge(input)
  writeFileSync(secrets, '{"TEST_EVAL_KEY":"rotated"}')
  process.env.JEV_BASE_URL = 'https://env.invalid'
  save('', 'second')
  await judge(input)
  pending.resolve(response)
  await first
  delete process.env.JEV_BASE_URL
  delete modelEnv.JEV_BASE_URL
  rmSync(secrets)
  save('', 'third', 'TEST_NEXT_KEY')
  await judge(input)
  assert.deepEqual(calls, [
    ['https://one.invalid/v1/chat/completions', 'first', 'Bearer inherited'],
    ['https://two.invalid/v1/chat/completions', 'second', 'Bearer local'],
    ['https://env.invalid/v1/chat/completions', 'second', 'Bearer rotated'],
    ['https://legacy.invalid/v1/chat/completions', 'third', 'Bearer legacy'],
  ])
  for (const bad of ['{"TEST_NEXT_KEY":"private', '[]', 'null', '{"TEST_NEXT_KEY":42}']) {
    writeFileSync(secrets, bad, { mode: 0o600 })
    await assert.rejects(judge(input), error => /secrets.json/.test(error.message) && !error.message.includes('private'))
  }
  assert.equal(calls.length, 4)
  const memory = standaloneJudge({ evaluate: [{ env: 'TEST_EVAL_KEY', model: 'memory' }] },
    { modelEnv: { ...modelEnv, JEV_BASE_URL: 'https://memory.invalid' }, envFile, send })
  await memory(input)
  assert.deepEqual(calls.at(-1), ['https://memory.invalid/v1/chat/completions', 'memory', 'Bearer inherited'])
})

test('磁盘配置不再是独立 Worker 时拒绝评估', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bruma-pending-mode-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const settingsPath = join(root, 'executor.json')
  const save = mode => writeFileSync(settingsPath, JSON.stringify({ mode, modelBaseURL: 'https://standalone.invalid', evaluate: [{ env: 'KEY', model: 'standalone' }] }))
  save('hub')
  const calls = []
  const judge = standaloneJudge({ mode: 'standalone', modelBaseURL: 'https://startup.invalid', evaluate: [{ env: 'KEY', model: 'startup' }] }, {
    settingsPath, modelEnv: { KEY: 'inherited' }, envFile: join(root, 'missing.env'),
    send: async (url, options) => { calls.push([url, JSON.parse(options.body).model]); return response },
  })
  await assert.rejects(judge(input), /运行模式已变更，请重启 Bruma.app 后再评估/)
  assert.equal(calls.length, 0, '不能使用非独立配置发起评估')
  save('standalone')
  await judge(input)
  assert.deepEqual(calls, [['https://standalone.invalid/v1/chat/completions', 'standalone']])
})


test('Chrome headless 模拟 Wails：设置提示、API Key 与立即重启交互', { timeout: 30000 }, async t => {
  const root = resolve('mac/app/frontend'), profile = mkdtempSync(join(tmpdir(), 'bruma-chrome-'))
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css' }
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    if (path === '/wails/runtime.js') {
      res.setHeader('content-type', 'text/javascript')
      res.end(`
        export const Events = { On() {} }
        window.calls = []
        window.settings = {worker:'w', host:'h', workRoot:'/work', projectsRoot:'/projects', evaluate:[{env:'KEY',model:'old'}], secrets:{models:{KEY:true}}}
        export const Call = { async ByName(name, ...args) {
          const method = name.split('.').at(-1)
          window.calls.push([method, args])
          if (method === 'SaveSettings') {
            window.settings = {...window.settings, ...args[0], needsRestart: args[0].worker !== 'w' || args[0].host !== 'h'}
          }
          if (method === 'GetSettings' || method === 'SaveSettings') return window.settings
          if (method === 'Snapshot') return {tasks:window.tasks, status:{level:1,text:'ok'}}
        }}
      `)
      return
    }
    const file = resolve(root, '.' + path)
    if (!file.startsWith(root + '/')) { res.writeHead(403).end(); return }
    try { const data = await import('node:fs/promises').then(fs => fs.readFile(file)); res.setHeader('content-type', mime[file.slice(file.lastIndexOf('.'))] || 'application/octet-stream'); res.end(data) }
    catch { res.writeHead(404).end() }
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const port = server.address().port, debugPort = 9500 + port % 1000, chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const child = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*', `http://127.0.0.1:${port}/index.html`], { stdio: 'ignore' })
  t.after(async () => { child.kill('SIGTERM'); await new Promise(resolve => server.close(resolve)); await new Promise(resolve => setTimeout(resolve, 500)); rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })
  const until = async check => {
    for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 100)) }
    throw new Error('Chrome UI test timed out')
  }
  let targets
  for (let i = 0; i < 100; i++) {
    try { targets = await fetch(`http://127.0.0.1:${debugPort}/json`).then(r => r.json()); if (targets.length) break } catch {}
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const target = targets?.find(row => row.type === 'page')
  assert.ok(target, 'Chrome 页面未启动')
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await once(socket, 'open')
  let id = 0; const replies = new Map()
  socket.addEventListener('message', event => { const data = JSON.parse(event.data); if (data.id && replies.has(data.id)) { replies.get(data.id)(data); replies.delete(data.id) } })
  const evaluate = expression => new Promise((resolve, reject) => {
    const current = ++id; replies.set(current, result => result.error ? reject(Error(result.error.message)) : resolve(result.result.result?.value))
    socket.send(JSON.stringify({ id: current, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
  })
  await until(() => evaluate(`window.calls?.some(([method]) => method === 'Snapshot')`))
  await evaluate(`document.querySelector('[data-route="settings"]').click()`)
  await until(() => evaluate(`document.querySelector('#setting-worker').value === 'w'`))
  assert.equal(await evaluate(`document.querySelectorAll('#setting-mode, [data-hub-only], #setting-hub, .tunnel-fields').length`), 0)
  await evaluate(`document.querySelector('#settings-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`)
  await until(() => evaluate(`document.querySelector('#error').textContent.includes('立即生效')`))
  assert.equal(await evaluate(`document.querySelector('#settings-restart').hidden`), true)
  assert.deepEqual(await evaluate(`Object.keys(window.calls.find(([method]) => method === 'SaveSettings')[1][0]).sort()`),
    ['cicdEnabled', 'evaluate', 'host', 'modelBaseURL', 'projectsRoot', 'workRoot', 'worker'])
  await evaluate(`document.querySelector('#setting-model-name').value='new'; document.querySelector('#setting-model-key').value='secret'; document.querySelector('#save-model-api-key').click()`)
  await until(() => evaluate(`window.calls.some(x=>x[0].endsWith('SetSecret')) && document.querySelector('#error').textContent.includes('API Key')`))
  assert.match(await evaluate(`document.querySelector('#error').textContent`), /API Key 已保存并立即生效/)
  assert.equal(await evaluate(`document.querySelector('#settings-restart').hidden`), true)
  assert.deepEqual(await evaluate(`window.calls.find(([method]) => method === 'SetSecret')[1]`), ['KEY', 'secret'])
  await evaluate(`window.tasks=[{state:'running',kind:'pr',number:1,repo:'example/demo'}]; document.querySelector('#refresh').click()`)
  await until(() => evaluate(`document.querySelector('#active').textContent === '1'`))
  await evaluate(`document.querySelector('#setting-worker').value='new'; document.querySelector('#settings-save').click()`)
  await until(() => evaluate(`!document.querySelector('#settings-restart').hidden`))
  await evaluate(`window.confirm=()=>false; document.querySelector('#restart-app').click()`)
  assert.equal(await evaluate(`window.calls.filter(x=>x[0]==='RestartApp').length`), 0)
  assert.equal(await evaluate(`document.querySelector('#restart-app').textContent`), '立即重启')
  await evaluate(`window.confirm=()=>true; document.querySelector('#restart-app').click()`)
  await until(() => evaluate(`window.calls.some(x=>x[0]==='RestartApp')`))
  assert.equal(await evaluate(`document.querySelector('#restart-app').disabled`), true)
  socket.close()
})
