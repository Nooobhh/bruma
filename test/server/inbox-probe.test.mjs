// deploy/server/inbox-probe.sh：用 bash 真跑，curl 换成假的（收件服务通不通、apprise 收到什么都由它定）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SCRIPT = new URL('../../deploy/server/inbox-probe.sh', import.meta.url).pathname

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'inbox-probe-')), bin = join(root, 'bin')
  mkdirSync(bin)
  // 问 /health：看 $INBOX_UP；往 apprise 发：记下正文和地址，看 $APPRISE_UP。
  writeFileSync(join(bin, 'curl'), `#!/bin/bash
case "$*" in
  */health*) [ "$INBOX_UP" = 1 ] ;;
  *) [ "$APPRISE_UP" = 1 ] || exit 22; for arg in "$@"; do case "$arg" in '{'*) echo "$arg" >> "$SENT" ;; esac; done; echo "\${@: -1}" >> "$SENT.url" ;;
esac
`)
  chmodSync(join(bin, 'curl'), 0o755)
  const sent = join(root, 'sent.log')
  const run = (inbox, apprise = 1) => spawnSync('bash', [SCRIPT], { encoding: 'utf8', cwd: root,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, PROBE_STATE: join(root, 'fails'), SENT: sent, INBOX_UP: String(inbox), APPRISE_UP: String(apprise) } })
  const messages = () => existsSync(sent) ? readFileSync(sent, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const urls = () => existsSync(`${sent}.url`) ? readFileSync(`${sent}.url`, 'utf8').trim().split('\n') : []
  return { root, run, messages, urls, state: () => readFileSync(join(root, 'fails'), 'utf8').trim() }
}

test('收件服务连续 3 分钟没回应才报，之后 30 分钟再报一次，恢复时报一次', () => {
  const s = setup()
  s.run(1)
  assert.equal(s.state(), '0 0')
  s.run(0); s.run(0)
  assert.deepEqual(s.messages(), [], '前两分钟不报')
  s.run(0)
  assert.equal(s.messages().length, 1)
  assert.equal(s.messages()[0].type, 'failure')
  assert.match(s.messages()[0].body, /已连续 3 分钟没回应/)
  for (let i = 0; i < 29; i++) s.run(0)
  assert.equal(s.messages().length, 1, '30 分钟内不重复报')
  s.run(0)
  assert.equal(s.messages().length, 2)
  s.run(1)
  assert.equal(s.messages().at(-1).type, 'success')
  assert.equal(s.state(), '0 0')
  s.run(1)
  assert.equal(s.messages().length, 3, '恢复只报一次')
})

test('apprise 也发不出去：下一分钟接着推，恢复的那一句没推出去也接着推', () => {
  const s = setup()
  s.run(0, 0); s.run(0, 0); s.run(0, 0); s.run(0, 0)
  assert.deepEqual(s.messages(), [])
  s.run(0, 1)
  assert.equal(s.messages().length, 1)
  s.run(1, 0)
  assert.notEqual(s.state(), '0 0', '恢复没说出去，先不清')
  s.run(1, 1)
  assert.equal(s.messages().at(-1).type, 'success')
})

test('抖了一两分钟就好：不报，也不报恢复', () => {
  const s = setup()
  s.run(0); s.run(0); s.run(1)
  assert.deepEqual(s.messages(), [])
  assert.equal(s.state(), '0 0')
})

test('和收件服务读同一份配置：~/.config/bruma-inbox/env 里写的 APPRISE_URL 照用，没写用 alerts 配置', () => {
  const s = setup()
  for (let i = 0; i < 3; i++) s.run(0)
  assert.deepEqual(s.urls(), ['http://127.0.0.1:8000/notify/alerts'])
  const t = setup()
  mkdirSync(join(t.root, '.config', 'bruma-inbox'), { recursive: true })
  writeFileSync(join(t.root, '.config', 'bruma-inbox', 'env'), 'INBOX_WRITE_TOKEN=w0123456789abcdef\nINBOX_READ_TOKEN=r0123456789abcdef\nAPPRISE_URL=http://127.0.0.1:8000/notify/ops\n')
  for (let i = 0; i < 3; i++) t.run(0)
  assert.deepEqual(t.urls(), ['http://127.0.0.1:8000/notify/ops'])
  // 照 systemd 读 EnvironmentFile 的方式读：值原样（& ; 不当 shell 跑），两边的空白和一对引号去掉，写了几次以最后一次为准。
  for (const [line, url] of [
    ['APPRISE_URL=https://notify.example/notify/ops?tag=oncall&format=text', 'https://notify.example/notify/ops?tag=oncall&format=text'],
    ['APPRISE_URL=http://127.0.0.1:8000/notify/a;touch ran', 'http://127.0.0.1:8000/notify/a;touch ran'],
    ['  APPRISE_URL="http://127.0.0.1:8000/notify/quoted"  ', 'http://127.0.0.1:8000/notify/quoted'],
    ["APPRISE_URL='http://127.0.0.1:8000/notify/single'", 'http://127.0.0.1:8000/notify/single'],
    ['APPRISE_URL=http://127.0.0.1:8000/notify/first\nAPPRISE_URL=http://127.0.0.1:8000/notify/last', 'http://127.0.0.1:8000/notify/last'],
  ]) {
    const u = setup()
    mkdirSync(join(u.root, '.config', 'bruma-inbox'), { recursive: true })
    writeFileSync(join(u.root, '.config', 'bruma-inbox', 'env'), `# 注释\nINBOX_WRITE_TOKEN=w0123456789abcdef\n${line}\n`)
    for (let i = 0; i < 3; i++) u.run(0)
    assert.deepEqual(u.urls(), [url], line)
    assert.ok(!existsSync(join(u.root, 'ran')), `${line}：配置文件不当 shell 跑`)
  }
})
