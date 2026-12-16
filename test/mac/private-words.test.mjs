// 推送前查私有词：装好 pre-push，用真的 git 往临时的裸仓库推；词表放在临时 HOME 里，不碰本机的。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findWords, hookScript, readWords } from '../../mac/hooks/private-words.mjs'

const SCRIPT = new URL('../../mac/hooks/private-words.mjs', import.meta.url).pathname

function setup(words = 'Secret-Host\n# 注释不算\n\n机密\n') {
  const root = mkdtempSync(join(tmpdir(), 'bruma-words-')), home = join(root, 'home'), remote = join(root, 'remote.git'), work = join(root, 'work')
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = (args, cwd = work) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, env, encoding: 'utf8' })
  mkdirSync(join(home, '.config', 'bruma'), { recursive: true })
  if (words !== null) writeFileSync(join(home, '.config', 'bruma', 'private-words.txt'), words)
  mkdirSync(remote); git(['init', '-q', '--bare'], remote)
  mkdirSync(work); git(['init', '-q']); git(['remote', 'add', 'origin', remote])
  const write = (path, text) => { mkdirSync(join(work, path, '..'), { recursive: true }); writeFileSync(join(work, path), text) }
  const commit = message => { git(['add', '-A']); const run = git(['commit', '-q', '-m', message]); assert.equal(run.status, 0, run.stderr); return git(['rev-parse', 'HEAD']).stdout.trim() }
  write('README.md', 'hello\n'); commit('chore: init')
  assert.equal(git(['push', '-q', '-u', 'origin', 'main']).status, 0)
  // 先推干净的 main，再装检查：装之前远端已有的不算这次的。
  const hook = join(work, '.git', 'hooks', 'pre-push')
  writeFileSync(hook, hookScript(process.execPath, SCRIPT)); chmodSync(hook, 0o755)
  const push = (...args) => git(['push', '-q', 'origin', ...args])
  const remoteHas = ref => git(['rev-parse', '-q', '--verify', ref], remote).status === 0
  return { home, git, write, commit, push, remoteHas }
}

test('词表：一行一个，空行和 # 开头的不算，不分大小写', () => {
  const s = setup()
  assert.deepEqual(readWords(s.home), ['secret-host', '机密'])
  assert.equal(readWords(join(s.home, 'nowhere')), null)
  assert.deepEqual(findWords(['secret-host'], 'a\nuse SECRET-HOST here\n'), [{ word: 'secret-host', line: 'use SECRET-HOST here' }])
})

test('干净的照推；加上的行里有私有词就拦下，说清哪个提交、哪个文件、哪个词，远端什么都没收到', () => {
  const s = setup()
  s.git(['switch', '-q', '-c', 'feat/a'])
  s.write('src/a.ts', 'export const a = 1\n'); s.commit('feat: add a')
  assert.equal(s.push('feat/a').status, 0, '干净的推得上去')
  s.write('src/b.ts', 'const host = "secret-host.example"\n'); const sha = s.commit('feat: add b')
  const run = s.push('feat/a')
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, new RegExp(`${sha.slice(0, 7)} src/b\\.ts：“secret-host”`))
  assert.match(run.stderr, /没推/)
  assert.notEqual(s.git(['rev-parse', 'origin/feat/a']).stdout.trim(), sha, '远端还停在上一个提交')
})

test('提交信息、新文件的路径（含二进制文件）、中文词也查；以 ++ 开头的内容行不当成文件头', () => {
  const message = setup()
  message.write('a.txt', 'x\n'); message.commit('fix: drop the 机密 limit')
  assert.match(message.push('HEAD:refs/heads/x').stderr, /提交信息：“机密”/)

  const path = setup()
  path.write('deploy/secret-host/run.sh', 'echo hi\n'); path.commit('chore: add script')
  assert.match(path.push('HEAD:refs/heads/x').stderr, /文件路径：“secret-host”/)

  const binary = setup()
  binary.write('img/Secret-Host.png', Buffer.from([0, 1, 2, 0, 255]).toString('binary')); binary.commit('chore: add image')
  assert.match(binary.push('HEAD:refs/heads/x').stderr, /文件路径：“secret-host”/)

  const empty = setup()
  empty.write('pkg/secret-host/.gitkeep', ''); empty.commit('chore: add package')
  assert.match(empty.push('HEAD:refs/heads/x').stderr, /文件路径：“secret-host”/, '新建的空文件没有内容行，路径也要查')

  const plus = setup()
  plus.write('notes.md', '++ secret-host\n'); plus.commit('docs: add notes')
  assert.match(plus.push('HEAD:refs/heads/x').stderr, /notes\.md：“secret-host”/, '算在 notes.md 的内容里，不当成路径')
})

test('路径只查这次新出现的：远端已有的文件，在里面删一行、改二进制文件都放行', () => {
  const s = setup()
  s.write('secret-host/notes.txt', 'one\ntwo\n'); s.write('secret-host/logo.png', Buffer.from([0, 1, 2]).toString('binary')); s.commit('chore: add files')
  assert.equal(s.push('--no-verify', 'main').status, 0, '模拟装检查之前就推上去的')
  s.write('secret-host/notes.txt', 'one\n'); s.commit('chore: drop a line')
  assert.equal(s.push('main').status, 0, s.push('main').stderr)
  s.write('secret-host/logo.png', Buffer.from([0, 1, 3]).toString('binary')); s.commit('chore: update logo')
  assert.equal(s.push('main').status, 0)
})

test('只在删掉的行里有、远端已经有的提交里有、删分支：都放行', () => {
  const s = setup()
  s.write('old.txt', 'secret-host\n'); s.commit('chore: add old')
  assert.equal(s.push('--no-verify', 'main').status, 0, '模拟装检查之前就推上去的')
  s.write('new.txt', 'clean\n'); s.commit('chore: add new')
  assert.equal(s.push('main').status, 0, '远端已有的那个提交不再查')
  rmSync(join(s.git(['rev-parse', '--show-toplevel']).stdout.trim(), 'old.txt')); s.commit('chore: remove old')
  assert.equal(s.push('main').status, 0, '删掉私有词放行')
  assert.equal(s.push('HEAD:refs/heads/tmp').status, 0)
  assert.equal(s.push('--delete', 'tmp').status, 0, '删分支放行')
  assert.equal(s.remoteHas('refs/heads/tmp'), false)
})

test('附注标签的说明里有就拦；轻量标签和干净的附注标签照推', () => {
  const s = setup()
  s.git(['tag', '-a', 'v1.0.0', '-m', 'release for 机密']); s.git(['tag', 'light'])
  assert.match(s.push('v1.0.0').stderr, /标签 v1\.0\.0 的说明：“机密”/)
  assert.equal(s.remoteHas('refs/tags/v1.0.0'), false)
  assert.equal(s.push('light').status, 0)
  s.git(['tag', '-a', 'v1.0.1', '-m', 'release 1.0.1'])
  assert.equal(s.push('v1.0.1').status, 0)
})

test('词表不见了：拦下、说清楚（只装在公开仓库，查不了宁可不推）', () => {
  const s = setup(null)
  s.write('a.txt', 'clean\n'); s.commit('chore: add a')
  const run = s.push('main')
  assert.notEqual(run.status, 0)
  assert.match(run.stderr, /词表 .*private-words\.txt 不见了/)
})
