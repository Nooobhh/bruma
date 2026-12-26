import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { taskScheduler } from '../../mac/executor/task-scheduler.mjs'
import { localConfig } from '../../mac/executor/local-projects.mjs'
import { setWorkerEnabled } from '../../mac/cli/worker.mjs'
import { ciGit } from '../../mac/executor/ci-snapshot.mjs'
import { workerShip } from '../../mac/executor/cd-plan.mjs'
import { fixture, file, item, digest } from './ci-fixture.mjs'

export function delivery(t, { ci = false, cd = { merge: 'squash' }, confirmPaths = [], lanes = { critical: ['value.mjs'] } } = {}) {
  const f = fixture(t, { lanes }), { task, project, root, g } = f
  const settings = { repo: root, confirmPaths }, path = join(root, 'executor.json')
  const config = JSON.parse(readFileSync(join(project.path, '.bruma/project.yml')))
  if (!ci) delete config.ci
  config.cd = cd
  const configure = () => {
    const text = JSON.stringify(config)
    f.put('.bruma/project.yml', text)
    Object.assign(project, { registered: true, cd: !!config.cd, ci: !!config.ci, revision: digest(text), config: localConfig(text) })
  }
  configure()
  const pr = () => ({ number: 1, state: state.merged ? 'closed' : 'open', title: 'feat: add value', labels: state.labels ?? [], head: { ref: 'author', sha: task.head, repo: { full_name: task.repo } },
    base: { ref: task.branch, sha: task.base }, ...(state.merged && { merged_at: 'today', merge_commit_sha: state.merged, merged: true }) })
  const state = { merges: 0, checks: 0, models: 0, answer: { files: [file], cases: [item], gaps: [] }, now: Date.now() }
  const writes = [], comments = [], statuses = {}, commands = []
  const tip = () => g('ls-remote', 'origin', 'refs/heads/trunk').split('\t')[0]
  const request = async (route, fields, method) => {
    if (route === 'graphql') return state.activity ?? {}
    state.requests = (state.requests ?? 0) + 1
    const name = route.split('?')[0].slice(`repos/${task.repo}`.length)
    assert.ok(route.startsWith(`repos/${task.repo}`))
    if (fields) {
      writes.push([name, fields]); state.beforeWrite?.(name, fields)
      if (name === '/issues/1/comments') comments.push(fields)
      else if (name === '/pulls/1/merge') {
        assert.equal(method, 'PUT'); assert.equal(fields.sha, task.head); assert.equal(fields.merge_method, cd.merge)
        state.merges++
        g('switch', '-q', 'trunk')
        if (cd.merge === 'rebase') {
          g('cherry-pick', 'trunk..author'); state.merged = g('rev-parse', 'HEAD')
        } else {
          g('merge', '--squash', '-q', 'author'); state.merged = f.commit(pr().title)
        }
        f.publish(); g('switch', '-q', 'author')
        state.afterMerge?.()
        return { merged: true, sha: state.merged }
      } else if (name === '/releases') {
        assert.ok(!state.release); state.release = fields
        state.afterRelease?.()
        return fields
      } else if (name.startsWith('/statuses/')) {
        assert.ok([...fields.description].length <= 140)
        ;(statuses[name.split('/')[2]] ??= []).unshift({ ...fields, created_at: new Date(state.now).toISOString() })
      } else throw Error('未预期写入 ' + name)
      state.afterWrite?.(fields)
      return {}
    }
    if (!name) return { full_name: project.repo, default_branch: 'trunk' }
    if (name === '/branches/trunk') return { commit: { sha: state.tip ?? tip() } }
    if (name === '/pulls') return state.merged ? [] : [pr()]
    if (name === '/pulls/1') return pr()
    if (name === '/issues/1/comments') return comments
    if (name.endsWith('/statuses')) return statuses[name.split('/')[2]] ?? []
    if (name.endsWith('/pulls')) return state.merged ? [pr()] : []
    if (name.startsWith('/commits/')) {
      const sha = name.split('/')[2]
      g('fetch', '-q', '--no-tags', 'origin', 'trunk')
      return { sha, commit: { message: g('log', '-1', '--format=%s', sha), tree: { sha: g('rev-parse', `${sha}^{tree}`) } },
        parents: [{ sha: g('rev-parse', `${sha}^`) }], files: g('diff', '--name-only', `${sha}^`, sha).split('\n').map(filename => ({ filename })) }
    }
    if (name === '/releases') return state.release ? [state.release] : []
    if (name === `/compare/${task.base}...${state.merged}`) return { status: 'ahead', merge_base_commit: { sha: g('merge-base', task.base, state.merged) } }
    if (name.startsWith('/compare/')) return { status: state.compare }
    throw Error('未预期读取 ' + name)
  }
  const make = () => taskScheduler(path, settings, { request, admit: async () => project, ship: workerShip(settings, {
    entry: f.entry, decisionsPath: join(root, 'decisions.json'), judge: async () => { state.models++; return JSON.stringify(state.answer) },
    box: (...args) => { state.checks++; return f.box(...args) }, now: () => state.now,
    git: async (cwd, args) => {
      const result = await ciGit(cwd, args)
      if (args.includes('push') && args.includes('--atomic')) { state.pushes = (state.pushes ?? 0) + 1; state.afterVersion?.() }
      return result
    },
    shell: async (command, options) => { commands.push(command); return state.shell(command, options) },
  }) })
  const queue = make(), run = (worker = queue) => worker.ship(project, task).done
  const scan = async (worker = queue) => {
    assert.deepEqual(await worker.scan([project]), [])
    while (!worker.idle()) await new Promise(resolve => setTimeout(resolve, 10))
    return worker.status().tasks.find(row => row.kind === 'publish')
  }
  const decide = (row, choice = 'approve', worker = queue) => worker.decide(project, row.key, row.decision.id, choice).done
  return { ...f, state, settings, run, queue, scan, make, decide, statuses, comments, writes, commands, config, configure, tip, toggle: on => setWorkerEnabled(on, path) }
}
