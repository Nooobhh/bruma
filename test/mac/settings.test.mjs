/** Mac 上的个人设置（mac/hooks/settings.mjs）：没写、写错按默认，账号不分大小写，排除的目录按项目根算，目录都读成真实路径。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { excluded, localSettings, ownedBy, parseSettings, settingsFile } from '../../mac/hooks/settings.mjs'

test('设置仍位于应用数据目录', () => {
  assert.equal(settingsFile('/home/x'), '/home/x/.local/share/bruma/executor.json')
})

test('没写的按默认：项目根 ~/Project，GitHub 上的都算，不排除，没有线上机器', () => {
  assert.deepEqual(parseSettings({}, '/home/x'), { projects: '/home/x/Project', owners: [], exclude: [], production: [], evaluate: [], evaluationBox: 'worker', confirmPaths: [] })
  assert.deepEqual(parseSettings(null, '/home/x'), parseSettings({}, '/home/x'))
  assert.deepEqual(parseSettings({ projectsRoot: 3, owners: 'acme', exclude: [1, ' ops ', ''], production: [null] }, '/home/x'),
    { projects: '/home/x/Project', owners: [], exclude: ['/home/x/Project/ops'], production: [], evaluate: [], evaluationBox: 'worker', confirmPaths: [] }, '写错的项按默认、空白去掉，排除的目录按项目根算')
  assert.equal(parseSettings({ projectsRoot: '~/code/' }, '/home/x').projects, '/home/x/code')
  const legacy = parseSettings({ hub: 'http://hub.invalid', projectsRoot: 'code/', exclude: ['work'] }, '/home/x')
  assert.deepEqual([legacy.projects, ...legacy.exclude], ['/home/x/code', '/home/x/code/work'])
})

test('文件没有、读不懂都按默认，不抛错', () => {
  const home = mkdtempSync(join(tmpdir(), 'bruma-settings-'))
  assert.deepEqual(localSettings(home), parseSettings({}, home))
  mkdirSync(join(home, '.local', 'share', 'bruma'), { recursive: true })
  writeFileSync(join(home, '.local', 'share', 'bruma', 'executor.json'), '{ 坏的')
  assert.deepEqual(localSettings(home), parseSettings({}, home))
  writeFileSync(join(home, '.local', 'share', 'bruma', 'executor.json'), JSON.stringify({ worker: 'mac-1', owners: ['Acme'], production: ['prod-1'], evaluate: [{ env: 'EVAL_KEY', model: 'eval-model', reasoning: true }, { env: 2, model: 'ignored' }], evaluationBox: '4c8g', confirmPaths: ['db/**'] }))
  assert.deepEqual(localSettings(home), { projects: join(home, 'Project'), owners: ['Acme'], exclude: [], production: ['prod-1'], evaluate: [{ env: 'EVAL_KEY', model: 'eval-model', reasoning: true }], evaluationBox: '4c8g', confirmPaths: ['db/**'] })
})

test('executor.json 的 evaluate 模型和 delivery 评估目标设置可被解析', () => {
  assert.deepEqual(parseSettings({
    evaluate: [{ env: ' EVAL_KEY ', model: ' judge-v1 ', reasoning: true }, { env: '', model: 'ignored' }, { env: 'KEY', model: 3 }],
    evaluationBox: ' 4c8g ', confirmPaths: [' db/** ', 2], production: [' prod-1 '],
  }, '/home/x'), {
    projects: '/home/x/Project', owners: [], exclude: [], production: ['prod-1'],
    evaluate: [{ env: 'EVAL_KEY', model: 'judge-v1', reasoning: true }], evaluationBox: '4c8g', confirmPaths: ['db/**'],
  })
})

test('自己的仓库：origin 在 owners 的账号下（不分大小写）；owners 空着时 GitHub 上的都算，别处的不算', () => {
  assert.equal(ownedBy('git@github.com:Acme/app.git', ['acme']), true)
  assert.equal(ownedBy('https://github.com/acme/app', ['Acme']), true)
  assert.equal(ownedBy('https://github.com/other/app.git', ['acme']), false)
  assert.equal(ownedBy('https://github.com/other/app.git', []), true)
  assert.equal(ownedBy('git@gitlab.com:acme/app.git', []), false)
  assert.equal(ownedBy('ssh://git@ssh.github.com:443/Acme/app.git', ['acme']), true, 'GitHub 的 443 端口地址：端口不是账号')
  assert.equal(ownedBy('https://bot:token@github.com/Acme/app.git', ['acme']), true)
  assert.equal(ownedBy('/Users/me/go/src/github.com/Acme/app', []), false, '本机路径里带 github.com 的不算')
  assert.equal(ownedBy('', []), false)
  assert.equal(ownedBy(null, []), false)
})

test('排除的目录：相对路径按项目根算，绝对路径照用；只认整段目录名', () => {
  const settings = { projects: '/p', exclude: ['work', '/elsewhere/x'] }
  assert.equal(excluded('/p/work', settings), true)
  assert.equal(excluded('/p/work/tool', settings), true)
  assert.equal(excluded('/p/workshop', settings), false)
  assert.equal(excluded('/elsewhere/x/y', settings), true)
  assert.equal(excluded('/p/app', settings), false)
})

test('项目根是软链：项目根和排除的目录（链接路径写的、相对的都算）读成链到的真实路径，和 git 给的路径对得上', () => {
  const disk = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-settings-disk-')))
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-settings-home-')))
  mkdirSync(join(disk, 'code', 'work'), { recursive: true })
  mkdirSync(join(disk, 'code', 'ops'))
  symlinkSync(join(disk, 'code'), join(home, 'code'))
  const settings = parseSettings({ projectsRoot: '~/code', exclude: [join(home, 'code', 'work'), 'ops'] }, home)
  assert.deepEqual(settings, { projects: join(disk, 'code'), owners: [], exclude: [join(disk, 'code', 'work'), join(disk, 'code', 'ops')], production: [], evaluate: [], evaluationBox: 'worker', confirmPaths: [] })
  assert.equal(excluded(join(disk, 'code', 'work', 'tool'), settings), true)
  assert.equal(excluded(join(disk, 'code', 'ops', 'kb'), settings), true)
})
