// 单个常驻进程拥有队列。手动和自动只提交目标，不提交执行命令。GitHub 是恢复依据，心跳不是账本。
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { admission, cicd, disabledReason, switchFile } from './local-projects.mjs'
import { PROJECT_FILE } from './project.ts'
import { REVIEW_STATUS, CONFIRM_STATUS } from './evidence.ts'
import { mark, retryableContext } from './ci-evidence.mjs'
import { activity, taskSource } from './task-github.mjs'

export const scheduling = () => ({ active: new Map(), lookups: new Map(), lanes: new Map(), tasks: new Map(), branches: new Map() })
export const taskKey = t => t.kind === 'pr' ? `${t.repo}#${t.number}:${t.head}:${t.base}` : `${t.repo}@${t.environment}:${t.merge}`
const stamp = file => statSync(file, { bigint: true, throwIfNoEntry: false })?.ctimeNs
const paused = reason => ({ state: 'paused', reason })
const cancelled = reason => ({ state: 'cancelled', reason })
const retryable = (task, statuses) => {
  const context = retryableContext(task, statuses)
  const confirm = statuses.get(CONFIRM_STATUS), review = statuses.get(REVIEW_STATUS)
  return !!context && (!confirm || confirm.state === 'success') && (!review || review.state !== 'failure')
}
const halt = result => { throw Object.assign(new Error(result.reason), { result }) }
export function shipGate(path, ship) {
  const control = cicd(path)
  if (!control.enabled) throw new Error(control.reason)
  if (!ship) throw new Error(disabledReason)
}

export function taskScheduler(path, settings, { shared = scheduling(), request, ship, changed = () => {}, now = Date.now,
  admit = dir => admission(settings, dir, path), source: injected } = {}) {
  const source = injected ?? ((project, validate) => taskSource(project, request, validate))
  const { active, lanes, tasks, branches } = shared
  const lookups = shared.lookups ?? (shared.lookups = new Map())
  // 每次加载重新补扫；在途、已写成功和新候选仍由同一进程共享。
  const scanned = new Map()
  let stopped = false
  const control = switchFile(path)
  // off→on、注销→恢复可能在同一个步骤内发生，不能靠结束时再读一次布尔值判断。
  const epoch = project => `${stamp(control)}:${stamp(join(project.path, PROJECT_FILE))}`
  function valid(project, token) {
    const state = cicd(path)
    if (stopped) halt(paused('执行方正在重载或退出'))
    if (!state.enabled) halt(paused(state.reason))
    if (epoch(project) !== token) halt(cancelled('开关或项目登记已变化，等待重新发现'))
  }
  async function check(project, token) {
    valid(project, token)
    const current = await admit(project.path).catch(error => halt(cancelled(error.message)))
    valid(project, token)
    if (current.repo !== project.repo || current.revision !== project.revision) halt(cancelled('仓库或配置已变化'))
    return current
  }
  function update(task, result) {
    Object.assign(task, result)
    if (!stopped) changed()
  }
  async function execute(task, project, remote, token, fresh, previous, manual) {
    const guard = async () => {
      valid(project, token)
      if (!await remote.current(task, current.config)) halt(cancelled('默认分支、目标提交或 PR 状态已变化'))
      await check(project, token)
    }
    // 等旧步骤收尾再接过进度。读取失败或总闸往返不能抹掉已经发生的写入。
    if (previous) {
      task.completed = previous.completed
      task.remaining = previous.remaining
      task.writes = previous.writes
      task.uncertain = previous.uncertain
      task.publishedSha = previous.publishedSha
      task.verified = previous.verified
      task.liveVersion = previous.liveVersion
      task.sent = previous.sent
      if (previous.revision === project.revision) task.succeeded = previous.succeeded
    }
    if (task.interrupted) halt(task.interrupted)
    const current = await check(project, token)
    if (manual) {
      // 查询期间不碰本地引用；轮到执行时重新核对目标，真正改 origin/HEAD 前再验一次。
      await guard()
      await remote.remember(task.branch, guard)
      valid(project, token)
      const before = branches.get(task.repo)
      const info = { branch: task.branch, base: task.base, token, revision: current.revision, path: current.path }
      if (before?.token === token && before.branch === task.branch && (before.base === task.base || before.candidate === task.base)) info.candidate = before.candidate
      branches.set(task.repo, info)
    }
    if (task.kind === 'publish' && !(current.config.cd?.publish || current.config.cd?.version)) halt(cancelled('未配置发布'))
    const evidence = await remote.evidence(task, current.config, fresh, !!ship?.reconcileCD)
    valid(project, token)
    const reconcileCI = task.kind === 'pr' && current.config.ci && ship?.reconcileCI
    const reconcileCD = current.config.cd && ship?.reconcileCD
    task.retryable = retryable(task, evidence.statuses)
    if (task.retryRequested) {
      if (task.kind !== 'pr' || !reconcileCI) halt(paused('该任务没有可重试的 CI'))
      const { statuses } = evidence
      const context = retryableContext(task, statuses)
      if (!retryable(task, statuses) || !context) {
        halt(paused('仅可重试普通检查失败或评估执行错误；人工裁决和评估打回不可重试'))
      }
      const previous = statuses.get(context)
      const description = `${mark(task)} 手动重试`
      await guard()
      task.uncertain = true
      await remote.ci(task).status({ context, state: 'pending', description })
      task.uncertain = false
      statuses.set(context, { ...previous, state: 'pending', description })
      evidence.result = undefined
      task.retryRequested = false
      task.retryable = false
    }
    // CI 的状态、评论和只建一次的原件都可逐笔对账；其他动作结果不明仍停下。
    if (reconcileCD) evidence.result = await reconcileCD(task, current, evidence, fresh)
    else if (reconcileCI) evidence.result = reconcileCI(task, current, evidence)
    if (task.kind === 'publish' && evidence.result?.state === 'verify' && ship?.backfillCandidate) {
      const binding = await ship.backfillCandidate(task, current, remote, evidence)
      if (binding) evidence.result = { ...evidence.result, backfill: binding, number: evidence.pull?.number, url: evidence.pull && `https://github.com/${task.repo}/pull/${evidence.pull.number}` }
    }
    const finish = result => {
      task.retryable = retryable(task, evidence.statuses)
      return result
    }
    if (evidence.result?.state === 'success') {
      task.uncertain = false
      // 步骤已返回不等于远端已有发布记录；只有对账成功才结束对新候选的跟踪。
      const info = branches.get(task.repo)
      if (task.kind === 'publish' && info?.candidate === task.merge) delete info.candidate
    }
    if (evidence.result) return finish(evidence.result)
    if (!ship) return finish(paused(disabledReason))
    if (!reconcileCI && !reconcileCD && task.uncertain) return finish({ state: 'verify', reason: '上次动作结果不明，等待核对' })
    if (!reconcileCI && !reconcileCD && task.succeeded) return finish({ state: 'success', reason: task.succeeded })
    await guard()
    // ship 只生成计划；一步一个动作。步骤内如有多次写入，每次通过 write 重新核验。
    const plan = await ship({ task: { ...task }, project: current, evidence, token,
      remote: task.kind === 'pr' && (reconcileCI || reconcileCD) ? remote.ci(task) : undefined,
      cd: reconcileCD ? remote.cd(task, current.config) : undefined })
    if (!plan?.length) return finish(paused('没有可执行步骤'))
    task.completed = []
    task.remaining = plan.map(step => step.name)
    for (const step of plan) {
      if (!['ci', 'cd'].includes(step.capability) || !current.config[step.capability] || (task.kind === 'publish' && step.capability !== 'cd')) {
        halt(paused('步骤超出已配置能力'))
      }
      await guard()
      update(task, { state: 'running', reason: step.name })
      const write = async (action, name = step.name) => {
        await guard()
        task.uncertain = true
        const value = await action()
        if (!reconcileCI || !task.writes.includes(name)) update(task, { writes: [...task.writes, name] })
        return value
      }
      const outcome = await step.run({ write, guard,
        versioned: versionSha => update(task, { versionSha }),
        sending: (sha, attempt) => update(task, { sent: { sha, attempt } }),
      })
      if (outcome?.publishedSha) task.publishedSha = outcome.publishedSha
      task.uncertain = outcome?.state === 'verify' && (outcome.uncertain ?? true)
      if (outcome?.state && outcome.state !== 'success') return finish(outcome)
      task.completed.push(step.name)
      task.remaining.shift()
      // 关闸只能阻止后续动作，不能撤销已确认的末步写入。
      if (task.remaining.length || !task.writes.length) valid(project, token)
      if (outcome?.remaining?.length) {
        update(task, outcome)
        valid(project, token)
        return finish(outcome)
      }
      if (outcome?.finished) return finish({ ...outcome, remaining: [] })
      if (!task.remaining.length && outcome?.state === 'success') return finish(outcome)
    }
    return finish({ state: 'success', reason: '步骤已完成' })
  }
  // 直到同仓前一个任务结束才读取证据。占位和查重之间没有 await，热换也沿用同一张表。
  function submit(project, target, { fresh = false, lookup, token = epoch(project) } = {}) {
    const { repo, revision } = project
    const key = taskKey({ ...target, repo })
    const existing = active.get(key)
    if (existing && existing.token === token && existing.task.revision === revision && !existing.stopped()) {
      if (target.retryRequested) throw new Error('当前任务不可重试或正在执行')
      return existing
    }
    // 登记或加载批次已换：旧任务仍占着仓库链尾，新请求必须在它收尾后重新对账。
    const previous = tasks.get(key)
    if (target.retryRequested && previous && !previous.retryable) throw new Error('当前任务不可重试或正在执行')
    const task = { ...target, repo, revision, key, ...(target.kind === 'pr' ? { url: `https://github.com/${repo}/pull/${target.number}` } : {}), state: 'queued', reason: '等候同仓任务', completed: [], remaining: [], writes: [] }
    const remote = lookup ?? source(project, () => valid(project, token))
    const done = (lanes.get(repo) ?? Promise.resolve()).then(async () => {
      try {
        const result = await execute(task, project, remote, token, fresh, previous, !!lookup)
        if (result.state === 'success') task.succeeded = result.reason
        else if (!['retry', 'paused'].includes(result.state)) delete task.succeeded
        update(task, result)
      } catch (error) {
        if (task.succeeded && !task.uncertain && ['paused', 'retry'].includes(error.result?.state ?? 'retry')) {
          // 读证据失败要重查，但这不是上次动作失败，不能因此重做。
          scanned.delete(repo)
          update(task, { state: 'success', reason: task.succeeded, pending: error.message })
        } else update(task, error.result ?? { state: task.state === 'running' ? 'verify' : 'retry', reason: error.message })
      } finally {
        delete task.stopping
        if (active.get(key) === handle) active.delete(key)
        if (lanes.get(repo) === done) lanes.delete(repo)
      }
      return task
    })
    const handle = { task, queued: Promise.resolve({ task, queued: true }), done, token, stopped: () => stopped }
    active.set(key, handle)
    tasks.set(key, task)
    lanes.set(repo, done)
    changed()
    return handle
  }
  function reconcile(projects) {
    const enabled = cicd(path).enabled
    const live = new Map(projects.filter(p => p.registered && (p.ci || p.cd)).map(p => [p.repo, p]))
    for (const [repo, info] of branches) {
      const p = live.get(repo)
      if (!enabled || !p || info.token !== epoch(p) || info.revision !== p.revision || info.path !== p.path) {
        branches.delete(repo)
        scanned.delete(repo)
      }
    }
    for (const task of tasks.values()) {
      const p = live.get(task.repo)
      const result = !p || p.revision !== task.revision ? cancelled('已注销或配置变化') : !enabled ? paused('总开关关闭') : null
      if (!result || task.state === 'success' || task.state === 'cancelled') continue
      if (task.state === 'running') task.stopping = result.reason
      else if (active.has(task.key)) { task.interrupted = result; update(task, result) }
      else update(task, result)
    }
    return enabled ? [...live.values()] : []
  }
  async function scan(project, token, mark) {
    const repo = project.repo
    const remote = source(project, () => valid(project, token)), seen = new Set()
    try {
      valid(project, token)
      const target = await remote.base()
      const current = await check(project, token)
      await remote.remember(target.branch, async () => {
        const latest = await remote.base()
        if (latest.branch !== target.branch || latest.base !== target.base) throw new Error('默认分支已变化，等待重查')
        await check(project, token)
      })
      // 仍在同仓队列的任务只会拿到旧 handle，不能消耗新到的证据变化。
      const inFlight = lanes.has(repo)
      const add = (candidate, fresh) => {
        valid(project, token)
        const key = taskKey({ ...candidate, repo })
        if (!seen.has(key)) submit(project, candidate, { fresh, token })
        seen.add(key)
      }
      for await (const pull of remote.pulls(target)) add(pull)
      const before = branches.get(repo)
      const info = { ...target, token, revision: project.revision, path: project.path }
      if (current.config.cd?.publish || current.config.cd?.version) {
        const publication = await remote.publication(target, current.config)
        if (publication) {
          // 观察到的前进与这轮证据是否到齐是两件事。仅同一登记下、同一首父链的最新候选能续查。
          const fresh = before?.token === token && before.branch === target.branch &&
            (before.base === publication.parent || before.candidate === publication.merge)
          if (fresh) info.candidate = publication.merge
          add(publication, fresh)
        }
      }
      valid(project, token)
      branches.set(repo, info)
      if (inFlight) scanned.delete(repo)
      else scanned.set(repo, { mark, at: now() })
      for (const [key, task] of tasks) {
        if (task.repo === repo && !seen.has(key) && !active.has(key)) tasks.delete(key)
      }
    } catch (error) {
      scanned.delete(repo)
      if (!stopped && branches.has(repo)) branches.get(repo).unverified = true
      if (!error.result || error.result.state === 'retry') throw error
    }
  }
  async function backfill(project, key, binding) {
    shipGate(path, ship)
    const task = tasks.get(key), token = epoch(project), lookupKey = `backfill:${key}`
    const eligible = () => !stopped && task && task === tasks.get(key) && !active.has(key) && task.state === 'verify' &&
      task.kind === 'publish' && task.repo === project.repo && task.revision === project.revision && binding && task.backfill === binding
    if (!eligible() || lookups.has(lookupKey)) throw Error('补发目标已变化或正在执行，请刷新任务')
    // 查证失败不能用 queued/paused 覆盖原任务。查证期间扫描可能已经接手同一个目标。
    lookups.set(lookupKey, true)
    try {
      const current = await check(project, token), cd = current.config.cd
      if (!cd?.publish && !cd?.version) throw Error('项目未配置发布')
      const remote = source(current, () => valid(project, token))
      if (!await remote.current(task, current.config)) throw Error('不是默认分支当前可补发的合入提交')
      await ship.checkBackfill(task, current, remote)
      await check(project, token)
      if (!eligible()) throw Error('补发目标已变化或正在执行，请刷新任务')
      ship.confirmBackfill(task)
      const { kind, branch, base, merge, environment, number, url } = task
      return submit(current, { kind, branch, base, merge, environment, number, url }, { token })
    } finally { lookups.delete(lookupKey) }
  }
  function retry(project, key) {
    const target = [...tasks.values()].find(item => item.repo === project.repo && item.key === key)
    if (!target || target.kind !== 'pr') throw new Error('找不到可重试的当前任务')
    return retryPull(project, target.number)
  }
  function retryPull(project, number) {
    shipGate(path, ship)
    if (stopped) throw new Error('执行方已停')
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error('PR 编号必须是正整数')
    const token = epoch(project), lookupKey = `retry:${project.repo}#${number}:${token}:${project.revision}`
    const existing = lookups.get(lookupKey)
    if (existing && !existing.stopped()) return existing
    const remote = source(project, () => valid(project, token))
    const lookup = check(project, token).then(async current => {
      const target = await remote.base()
      const candidate = await remote.pull(target, number)
      valid(project, token)
      const accepted = submit(current, { ...candidate, retryRequested: true }, { lookup: remote, token })
      return accepted
    })
    const queued = lookup.then(accepted => accepted.queued)
    const done = lookup.then(accepted => accepted.done)
    queued.catch(() => {}); done.catch(() => {})
    const handle = { queued, done, token, stopped: () => stopped }
    lookups.set(lookupKey, handle)
    lookup.finally(() => { if (lookups.get(lookupKey) === handle) lookups.delete(lookupKey) }).catch(() => {})
    return handle
  }
  function shipPull(project, number) {
    shipGate(path, ship)
    if (stopped) throw new Error('执行方已停')
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error('PR 编号必须是正整数')
    const { repo, revision } = project
    const token = epoch(project)
    const lookupKey = `${repo}#${number}:${token}:${revision}`
    const existingLookup = lookups.get(lookupKey)
    if (existingLookup && !existingLookup.stopped()) return existingLookup
    const remote = source(project, () => valid(project, token))
    // 只合并正在进行的查询。拿到快照就交给 submit 按 head/base 查重，后来的请求要能看到新提交。
    const lookup = check(project, token).then(async current => {
      const target = await remote.base()
      const candidate = await remote.pull(target, number)
      valid(project, token)
      const accepted = submit(current, candidate, { lookup: remote, token })
      handle.task = accepted.task
      return accepted
    }).finally(() => {
      if (lookups.get(lookupKey) === handle) lookups.delete(lookupKey)
    })
    const queued = lookup.then(accepted => accepted.queued)
    const done = lookup.then(accepted => accepted.done)
    // 调用方只等待其中一个，校验错误仍要从任一入口可见。
    queued.catch(() => {})
    done.catch(() => {})
    const handle = { queued, done, token, stopped: () => stopped }
    lookups.set(lookupKey, handle)
    return handle
  }
  return {
    async scan(projects) {
      const errors = [], live = reconcile(projects)
      if (stopped || !live.length) return errors
      const tokens = new Map(live.map(p => [p.repo, epoch(p)]))
      const marks = injected && !request ? new Map() : await activity(live, request).catch(() => new Map())
      const due = new Set()
      for (const task of tasks.values()) {
        // 历史提交没有发布记录并非在途动作，状态有变化由探测唤醒，不用每轮回看所有 PR。
        const checking = task.state === 'verify' && (task.kind === 'pr' || task.uncertain || branches.get(task.repo)?.candidate === task.merge)
        if (active.has(task.key) || task.pending || task.state === 'retry' || checking ||
            (task.state === 'manual' && task.decision?.expires <= now())) due.add(task.repo)
      }
      await Promise.all(live.map(async project => {
        const { repo } = project, last = scanned.get(repo), mark = marks.get(repo)
        if (mark && last?.mark === mark && !due.has(repo) && now() - last.at < 60 * 60_000) return
        try { await scan(project, tokens.get(repo), mark) }
        catch (error) { errors.push({ path: project.path, error: error.message }) }
      }))
      return errors
    },
    // 由同一常驻实例接手动请求，绝不在另一个 CLI 进程另建队列。
    decide(project, key, id, choice) {
      shipGate(path, ship)
      const task = tasks.get(key)
      if (stopped || !ship.decide || !task || active.has(key) || task.repo !== project.repo || task.revision !== project.revision) throw Error('裁决目标已变化')
      ship.decide(task, id, choice)
      const { kind, branch, number, head, base } = task
      return submit(project, { kind, branch, number, head, base })
    },
    ship(project, target) {
      shipGate(path, ship)
      if (stopped) throw new Error('执行方已停')
      return submit(project, target)
    },
    shipPull,
    backfill,
    retryPull,
    retry,
    status: () => ({ tasks: [...tasks.values()], branches: Object.fromEntries([...branches].filter(([, b]) => !b.unverified).map(([repo, { branch, base }]) => [repo, { branch, base }])) }),
    stop() { stopped = true },
    idle: () => active.size === 0 && lookups.size === 0,
  }
}
