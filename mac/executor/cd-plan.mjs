import { ciShip, confirmCI, refAt } from './ci-plan.mjs'
import { publicationSteps, resumeDelivery } from './cd-publish.mjs'
import { checkPassed, deliveryLane, lanePassed, reconcileCI } from './ci-evidence.mjs'
import { ciGit, withSnapshot } from './ci-snapshot.mjs'
import { CONFIRM_STATUS, MERGE_STATUS, PUBLISH_STATUS } from './evidence.ts'
import { LANE_STATUS, isDoc, laneFromStatus, parseNumstat } from './lanes.ts'
import { decisions, fingerprint, recorded } from './local-decision.mjs'
import { resumePull } from './task-github.mjs'

export { deliveryLane }

// 本机门禁只处理自己负责的那一项，不能遮住其他失败。
function otherFailures(statuses) {
  const rest = new Map(statuses)
  if (rest.get(CONFIRM_STATUS)?.description?.startsWith('#')) rest.delete(CONFIRM_STATUS)
  return resumePull(rest)
}

const verify = reason => ({ state: 'verify', reason })

// GitHub 的 merge API 只能锁 head。合入前再核 base；续发时还要核首父和实际合入树。
export function mergeProof(task, tree, ref, paths) {
  const binding = fingerprint([task.repo, task.number, task.head, task.branch, task.base, task.revision, tree, ref, paths])
  return `#${task.number} 准备合并 ${task.base} ${tree} ${binding.slice(0, 32)}`
}

async function merge(ctx, paths) {
  const { task, project, evidence, cd, remote, write, gate, git = ciGit } = ctx
  const run = args => git(project.path, args)
  const tree = await withSnapshot(ctx, async ({ run, merged }) => (await run(['rev-parse', `${merged}^{tree}`])).trim())
  const changes = parseNumstat(await run(['diff', '--numstat', '--no-renames', '-z', task.base, tree]))
  const pr = await remote.pull()
  if (pr.draft) return { state: 'paused', reason: '等待作者将打回的草稿转为正式 PR' }
  const { risk, lane } = deliveryLane(project.config.lanes, changes, paths, pr.labels)
  const ref = lane === 'full' ? evidence.original?.ref : undefined
  const required = risk.length && `不可逆路径：${risk.join('、')}`
  if (required) {
    const pending = await gate(required, ref)
    if (pending) return pending
  }
  const description = mergeProof(task, tree, ref, paths)
  const previous = evidence.statuses.get(MERGE_STATUS)
  if (previous?.state !== 'pending' || previous.description !== description) {
    await write(() => remote.status({ context: MERGE_STATUS, state: 'pending', description }), MERGE_STATUS)
  }
  if (project.config.ci) {
    if (lane === 'docs') {
      evidence.statuses = await remote.statusesOf(task.head)
      if (!lanePassed(task, evidence.statuses, 'docs')) return verify('缺少文档免评估核验记录')
    } else if (lane === 'direct') {
      evidence.statuses = await remote.statusesOf(task.head)
      if (!checkPassed(task, evidence.statuses) || !lanePassed(task, evidence.statuses, 'direct')) return verify('缺少小改动检查或免评估核验记录')
    } else {
      const blocked = await confirmCI(ctx, ref, evidence.original)
      if (blocked) return blocked
    }
  } else {
    evidence.statuses = await remote.statusesOf(task.head)
    const blocked = otherFailures(evidence.statuses)
    if (blocked) return blocked
  }
  if (required) {
    const pending = await gate(required, ref)
    if (pending) return pending
  }
  const latest = evidence.statuses.get(MERGE_STATUS)
  if (latest?.state !== 'pending' || latest.description !== description) return verify('合并意图未核实')
  const result = await write(cd.merge)
  if (!result?.merged || !/^[a-f0-9]{40}$/.test(result.sha)) return verify('合并结果未核实')
  const config = project.config.cd
  const remaining = lane === 'docs' || !(config.publish || config.version) ? [] : ['版本', ...(config.publish ? ['发布'] : []), ...(config.publish && config.health ? ['核对'] : [])]
  return { state: 'success', reason: lane === 'docs' ? '仅文档，已合并' : '已合并', merge: result.sha, remaining }
}

function backfillBinding(task, pull) {
  return fingerprint(['backfill', task.repo, task.branch, task.merge, task.environment, task.revision, pull.number, pull.head.sha])
}

// 仅为无意图、无发布动作的当前合入提供确认入口。超过 GitHub 文件列表上限时也必须看到代码改动。
function candidate(task, project, { statuses, pull, result }, commit) {
  if (!pull || result?.state === 'cancelled' || task.environment !== 'default' ||
      task.uncertain || task.sent || task.succeeded || statuses.has(MERGE_STATUS) || statuses.has(PUBLISH_STATUS) || statuses.has('bruma/version') ||
      !Number.isSafeInteger(pull.number) || !/^[a-f0-9]{40}$/.test(pull.head.sha) || commit.sha !== task.merge ||
      !commit.parents?.[0]?.sha || !commit.commit?.tree?.sha) return
  const code = path => path && !isDoc(project.config.lanes, path)
  if (!commit.files?.some(file => code(file.filename) || code(file.previous_filename))) return
  return backfillBinding(task, pull)
}

// 合入后不能拿第三方合并或旧的 check/review 当成独立 Worker 的准入记录。
async function authorize(ctx, paths, local, target, pushing) {
  const { task, project, cd, evidence, git = ciGit } = ctx
  const { pull, statuses } = evidence
  const commit = await cd.commit(), tree = commit.commit?.tree?.sha
  let base = commit.parents?.[0]?.sha
  if (commit.sha !== task.merge || !base || !tree) return verify('缺少合入提交和父提交')
  const routeOf = async (labels = []) => {
    await ctx.guard()
    await git(project.path, ['fetch', '--no-tags', '--no-write-fetch-head', 'origin', `refs/heads/${task.branch}`])
    const changes = parseNumstat(await git(project.path, ['diff', '--numstat', '--no-renames', '-z', base, task.merge]))
    return deliveryLane(project.config.lanes, changes, paths, labels)
  }
  if (!pull) {
    const lane = statuses.get(LANE_STATUS)
    if (lane?.state !== 'success' || laneFromStatus(lane.description) !== 'direct') return verify('没有合入或直通证据')
    if (project.config.ci) return verify('直通缺少绑定目标的逐例评估证据')
    const route = await routeOf()
    if (route.risk.length) return { state: 'manual', reason: '不可逆路径必须经完整 PR 确认，停止直通发布' }
    if (route.lane !== 'direct') return verify('直通不符合当前分流规则')
    return
  }
  const head = pull.head.sha, number = pull.number
  const rows = await cd.statusesOf(head), proof = rows.get(MERGE_STATUS)
  if (!proof) {
    const approval = local.backfill(backfillBinding(task, pull))
    if (approval) {
      // 只允许本轮自己切出的版本；断电后不凭远端 tag、标题或状态改投别的提交。
      if (target && target !== task.merge && target !== approval.versionSha) return verify('补发版本目标不符')
      if (pushing && target) local.saveBackfill({ ...approval, versionSha: target })
      return
    }
    const backfill = candidate(task, project, evidence, commit)
    return { ...verify('没有独立合并意图，不补发历史 PR'), uncertain: !!task.uncertain,
      ...(backfill && { backfill, number, url: `https://github.com/${task.repo}/pull/${number}` }) }
  }
  if (project.config.cd.merge === 'rebase') {
    // 多提交 rebase 的合入 SHA 是最后一个提交，不是直接接在受测 base 上。
    const start = /^#\d+ 准备合并 ([0-9a-f]{40}) /.exec(proof?.description)?.[1]
    if (!start) return verify('无法核实 rebase 起点')
    const comparison = await cd.compare(start, task.merge)
    if (comparison.status !== 'ahead' || comparison.merge_base_commit?.sha !== start) return verify('rebase 起点已变化')
    base = start
  }
  const source = { ...task, kind: 'pr', number, head, base }
  const route = project.config.ci || paths.length ? await routeOf(pull.labels) : undefined
  const ref = project.config.ci && route.lane === 'full' ? await refAt({ ...ctx, task: source }) : undefined
  if (proof?.state !== 'pending' || proof.description !== mergeProof(source, tree, ref, paths)) return verify('合入树、首父、配置或合并证据不符')
  const gate = recorded(source, rows)
  if (!project.config.ci) {
    const blocked = otherFailures(rows)
    if (blocked) return verify(blocked.reason)
  }
  if (route?.risk.length) {
    const missing = gate(`不可逆路径：${route.risk.join('、')}`, ref)
    if (missing) return missing
  }
  if (project.config.ci) {
    if (route.lane === 'docs') return verify('纯文档合并无需发布')
    if (route.lane === 'direct') {
      if (!checkPassed(source, rows) || !lanePassed(source, rows, 'direct')) return verify('小改动合入缺少检查或免评估核验记录')
      return
    }
    if (!ref) return verify('评估原件缺失')
    const run = args => git(project.path, args)
    await ctx.guard()
    await run(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', `refs/bruma/eval/${number}`])
    const saved = JSON.parse(await run(['show', `${ref}:.bruma-evaluation.json`]))
    const remote = { statusesOf: cd.statusesOf, comments: () => cd.comments(number) }
    const previous = { ...ctx, task: source, remote, evidence: { statuses: rows }, gate }
    return confirmCI(previous, ref, { data: saved.evaluation, originalHead: saved.head })
  }
}

export function workerShip(settings, overrides = {}) {
  const local = decisions(overrides.now ?? Date.now, overrides.decisionsPath)
  return ciShip(settings, overrides, {
    gate: local.gate, decide: local.decide, list: local.list,
    async backfillCandidate(task, project, remote, evidence) {
      const head = evidence.pull?.head?.sha
      if (!head || (await remote.cd(task, project.config).statusesOf(head)).has(MERGE_STATUS)) return
      return candidate(task, project, evidence, await remote.cd(task, project.config).commit())
    },
    async checkBackfill(task, project, remote) {
      const evidence = await remote.evidence(task, project.config, false, true)
      const cd = remote.cd(task, project.config)
      const binding = candidate(task, project, evidence, await cd.commit())
      if (!binding || task.backfill !== binding || (await cd.statusesOf(evidence.pull.head.sha)).has(MERGE_STATUS)) {
        throw Error('已发布、已有交付记录或不再是可补发的合入提交')
      }
    },
    confirmBackfill: (task) => local.confirmBackfill({ ...task, backfill: task.backfill }),
    reconcileCD(task, project, evidence, fresh) {
      if (task.kind !== 'pr') return resumeDelivery(task, project, evidence, fresh, overrides.now?.() ?? Date.now())
      const { statuses, result } = evidence
      const confirm = statuses.get(CONFIRM_STATUS)
      if (confirm && confirm.state !== 'success' && !confirm.description?.startsWith('#')) return result
      if (result?.state === 'failed') return result
      if (project.config.ci) return reconcileCI(task, project, { statuses })
      return otherFailures(statuses)
    },
    steps(ctx, step) {
      const paths = ctx.project.config.lanes.confirm
      return ctx.task.kind === 'pr' ? { merge: step(input => merge(input, paths)) }
        : publicationSteps(ctx, step, (input, target, pushing) => authorize(input, paths, local, target, pushing))
    },
  })
}
