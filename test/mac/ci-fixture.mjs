import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localConfig } from '../../mac/executor/local-projects.mjs'
import { runBox } from '../../mac/executor/ci-snapshot.mjs'

export const digest = value => createHash('sha256').update(value).digest('hex')
export const file = { path: '.bruma/tests/pr1-value.test.mjs', content: `import test from 'node:test'
import assert from 'node:assert/strict'
import { value } from '../../value.mjs'
test('value', () => assert.equal(value, 2))\n` }
export const item = { file: file.path, name: 'value', kind: 'acceptance', scenario: '取值', expect: '应为 2', goalRelated: true }
export function fixture(t, { conflict, ignored, lanes = { critical: ['value.mjs'] } } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ci-project-')), path = join(root, 'sample'), origin = join(root, 'origin.git')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(path); mkdirSync(join(path, '.bruma')); mkdirSync(join(root, 'bin'))
  writeFileSync(join(root, 'bin/instabox'), '#!/bin/sh\nexit 9\n', { mode: 0o755 })
  const g = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@localhost', ...args],
    { cwd: path, encoding: 'utf8', env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file' } }).trim()
  const put = (name, content) => writeFileSync(join(path, name), content)
  const commit = name => { g('add', '.'); g('commit', '-qm', name); return g('rev-parse', 'HEAD') }
  g('init', '-q', '-b', 'trunk'); g('init', '-q', '--bare', origin); g('remote', 'add', 'origin', origin)
  put('.gitignore', '.bruma/\n'); put('value.mjs', 'export const value = 1\n')
  if (ignored) put('.gitattributes', '.bruma/** export-ignore\n')
  commit('initial'); g('branch', 'author')
  put('base', 'base'); if (conflict) put('value.mjs', 'export const value = 3\n')
  const base = commit('base'); g('switch', '-q', 'author'); put('value.mjs', 'export const value = 2\n')
  const head = commit('head')
  const publish = () => g('push', '-q', 'origin', 'trunk', 'author', 'author:refs/pull/1/head')
  publish()
  const source = JSON.stringify({ description: '示例', ...(lanes ? { lanes } : {}), ci: { local: ['test', 'eval'], stages: {
    test: ['test -f base && test -f value.mjs && test ! -e .bruma && test -z "$BRUMA_RUN_DIR"'],
    eval: ['test ! -e .bruma/project.yml && test ! -e .bruma/other && node --test --test-reporter=junit .bruma/tests/*.mjs > "$OUT/eval.xml"'],
  }, evaluate: { stage: 'eval', dir: '.bruma/tests', junit: '$OUT/eval.xml' } } })
  put('.bruma/project.yml', source); put('.bruma/other', 'private')
  const project = { path, repo: 'example/sample', revision: digest(source), config: localConfig(source) }
  const task = { repo: project.repo, kind: 'pr', number: 1, branch: 'trunk', head, base }
  const box = (entry, cwd, args, env) => runBox(entry, cwd, args, { ...env, HOME: root, BOXCI_HOME: join(root, 'boxci'), PATH: `${root}/bin:${process.env.PATH}`, GIT_ALLOW_PROTOCOL: 'file' })
  return { root, project, task, put, commit, publish, g, guard: async () => {}, box, entry: fileURLToPath(new URL('../../bin/boxci.mjs', import.meta.url)) }
}
