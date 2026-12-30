// 发现阶段只读 GitHub 并校正 origin/HEAD。CI 的写接口限当前 PR 的状态和评论。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { childEnv } from './proxy.ts'
import { git } from './local-projects.mjs'
import { ownBranch, returnedLabel, CHECK_STATUS, REVIEW_STATUS, MERGE_STATUS, CONFIRM_STATUS, PUBLISH_STATUS, MAX_PUBLISHES, REPUBLISH_MS, HANDED } from './evidence.ts'
import { LANE_STATUS, laneFromStatus, isDoc } from './lanes.ts'
import { released } from './version.ts'

const run = promisify(execFile)
async function github(route, fields, method = 'POST') {
  const args = fields ? ['-X', method, ...Object.entries(fields).flatMap(([k, v]) => ['-f', `${k}=${v}`])] : []
  const { stdout } = await run('gh', ['api', '--hostname', 'github.com', route, ...args], { env: childEnv(), timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })
  return JSON.parse(stdout)
}

const id = sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha)
const eligible = (repo, pull, branch) => ownBranch(repo, pull) && pull.base?.ref === branch && pull.head.ref &&
  !/^bruma\/[0-9a-f]{8}$/i.test(pull.head.ref) && (!pull.draft || returnedLabel(pull))
const stop = (state, reason) => ({ state, reason })
const verify = reason => stop('verify', reason)

// 一轮共用一次 GraphQL。只做唤醒，不拿它当交付证据；截断、缺项或失败的仓库照常分页细查。
export async function activity(projects, request = github) {
  const marks = new Map()
  if (!projects.length) return marks
  const commit = 'oid status { contexts { id } }'
  const fields = `defaultBranchRef { name target { ... on Commit { ${commit} } } }
    pullRequests(states: OPEN, first: 50) { pageInfo { hasNextPage } nodes {
      number baseRefName baseRefOid headRefOid isDraft updatedAt labels(first: 10) { nodes { name } }
      comments(last: 1) { nodes { id updatedAt } } commits(last: 1) { nodes { commit { ${commit} } } }
    } }`
  const query = `query { ${projects.map(({ repo }, i) => {
    const [owner, name] = repo.split('/')
    return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields} }`
  }).join(' ')} }`
  const { data, errors } = await request('graphql', { query })
  if (errors?.length) return marks
  projects.forEach(({ repo }, i) => {
    const item = data?.[`r${i}`], pulls = item?.pullRequests
    if (item?.defaultBranchRef?.name && id(item.defaultBranchRef.target?.oid) &&
        pulls?.pageInfo?.hasNextPage === false && Array.isArray(pulls.nodes)) marks.set(repo, JSON.stringify(item))
  })
  return marks
}

// head 上的旧成功状态没有 base 和配置版本，不能跳过复测。bruma/evaluation 也不是逐例结果。
export function resumePull(statuses) {
  const review = statuses.get(REVIEW_STATUS), confirm = statuses.get(CONFIRM_STATUS)
  if ((confirm && confirm.state !== 'success') || (review?.state === 'failure' && review.description?.endsWith(HANDED))) return stop('manual', '等待人工裁决')
  if (statuses.get(MERGE_STATUS)?.state === 'failure') return stop('failed', '合并失败')
  for (const [context, item] of statuses) {
    if (![CHECK_STATUS, REVIEW_STATUS].includes(context) && !context.startsWith('bruma/eval/')) continue
    if (item.state === 'failure') return stop('repair', `${context} 未通过，等待修复`)
    if (item.state !== 'success') return verify(`${context} 结果待核对`)
  }
}

export function resumePublish(statuses, pull, config, fresh, now = Date.now()) {
  const publish = statuses.get(PUBLISH_STATUS)
  if (publish?.state === 'success') return publish.description?.includes('没单独发布')
    ? verify('未单独发布，需核实首父提交') : stop('success', '已有发布成功记录')
  if (publish && publish.state !== 'failure') return verify('发布结果未确认')
  const lane = statuses.get(LANE_STATUS)
  if (!pull) {
    const kind = lane?.state === 'success' && laneFromStatus(lane.description)
    if (kind === 'docs') return stop('success', '免检文档，不发布')
    if (kind !== 'direct' || (config.check.length && statuses.get(CHECK_STATUS)?.state !== 'success')) return verify('缺少合并或直通检查证据')
  }
  if (!publish) return fresh ? undefined : verify('历史提交没有发布结果，先核对目标版本')
  const attempts = Number(/第 (\d+) 次/.exec(publish.description ?? '')?.[1])
  if (!attempts || !Number.isFinite(Date.parse(publish.created_at)) || !publish.description.includes('次发布没成')) return verify('上次发布结果不明')
  if (attempts >= MAX_PUBLISHES) return stop('failed', '发布重试已用完')
  if (now - Date.parse(publish.created_at) < REPUBLISH_MS) return stop('retry', '等待发布重试')
}

export function taskSource(project, request = github, validate) {
  const { repo, path } = project
  const get = async suffix => {
    validate?.()
    try { return await request(`repos/${repo}${suffix}`) }
    catch (error) {
      // 证据读取失败不是评估失败，不能由 CI 把已有结论写成 error。
      throw Object.assign(error, { result: stop('retry', error.message) })
    }
  }
  async function* pages(route) {
    for (let page = 1; ; page++) {
      const rows = await get(`${route}${route.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
      if (!Array.isArray(rows)) throw new Error('GitHub 分页响应无效')
      yield* rows
      if (rows.length < 100) return
    }
  }
  async function base() {
    const remote = await get('')
    const branch = remote.default_branch
    if (!branch || remote.full_name?.toLowerCase() !== repo) throw new Error('无法确认 GitHub 仓库和默认分支')
    const sha = (await get(`/branches/${encodeURIComponent(branch)}`)).commit?.sha
    if (!id(sha)) throw new Error('无法确认默认分支提交')
    return { branch, base: sha }
  }
  async function remember(branch, beforeWrite) {
    const ref = `refs/remotes/origin/${branch}`
    await git(path, ['check-ref-format', `refs/heads/${branch}`])
    if (await git(path, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], 1) !== ref) {
      await beforeWrite()
      await git(path, ['symbolic-ref', 'refs/remotes/origin/HEAD', ref])
    }
  }
  async function* pulls(target) {
    for await (const pr of pages(`/pulls?state=open&base=${encodeURIComponent(target.branch)}`)) {
      if (pr.state !== 'open' || !eligible(repo, pr, target.branch)) continue
      if (!id(pr.head.sha) || !id(pr.base.sha)) throw new Error(`PR #${pr.number} 的头提交或基准提交无效`)
      if (pr.base.sha !== target.base) continue
      yield { ...target, kind: 'pr', number: pr.number, head: pr.head.sha }
    }
  }
  async function pull(target, number) {
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error('PR 编号必须是正整数')
    const pr = await get(`/pulls/${number}`)
    if (pr.number !== number) throw new Error(`找不到 PR #${number}`)
    if (pr.state !== 'open' || pr.merged) throw new Error(`PR #${number} 已关闭或已合并`)
    if (!ownBranch(repo, pr)) throw new Error(`PR #${number} 来自外部 fork，本机 Worker 不接管`)
    if (pr.base?.ref !== target.branch) throw new Error(`PR #${number} 的目标分支是 ${pr.base?.ref ?? '未知'}，不是默认分支 ${target.branch}`)
    if (/^bruma\/[0-9a-f]{8}$/i.test(pr.head?.ref ?? '')) throw new Error(`PR #${number} 是中台工单分支，本机独立 Worker 不接管`)
    if (pr.draft && !returnedLabel(pr)) throw new Error(`PR #${number} 是草稿，请先转为正式 PR 再交接`)
    if (!id(pr.head?.sha) || !pr.head?.ref) throw new Error(`无法确认 PR #${number} 的头提交`)
    if (pr.base?.sha !== target.base) throw new Error(`PR #${number} 的基准提交与默认分支 ${target.branch} 不一致，请同步或稍后重试`)
    return { ...target, kind: 'pr', number, head: pr.head.sha }
  }
  // 不按关闭时间猜最近合入。只沿默认分支第一父链越过已确认的文档和版本提交，遇到其他提交绝不回头发旧版。
  async function publication(target, config) {
    let sha = target.base
    while (sha) {
      const commit = await get(`/commits/${sha}`)
      if (commit.sha !== sha) throw new Error('无法核实合入提交')
      const parent = commit.parents?.[0]?.sha
      const files = commit.files
      if (id(parent) && files?.length && files.length < 300 &&
        ((commit.parents.length === 1 && released(commit, !!config.cd.version)) ||
          files.every(f => isDoc(config.lanes, f.filename) && (!f.previous_filename || isDoc(config.lanes, f.previous_filename))))) {
        sha = parent
        continue
      }
      return { ...target, kind: 'publish', environment: 'default', merge: sha, parent }
    }
  }
  async function merged(task) {
    for await (const pr of pages(`/commits/${task.merge}/pulls`)) {
      if (pr.merge_commit_sha === task.merge && pr.merged_at && pr.base?.ref === task.branch) return pr
    }
  }
  async function current(task, config) {
    const target = await base()
    if (task.kind === 'publish') return target.branch === task.branch && (target.base === task.base || target.base === task.versionSha) &&
      (await publication(target, config))?.merge === task.merge
    if (target.base !== task.base || target.branch !== task.branch) return false
    const pr = await get(`/pulls/${task.number}`)
    return pr.state === 'open' && !pr.merged && pr.number === task.number && eligible(repo, pr, target.branch) &&
      pr.base.sha === task.base && pr.head.sha === task.head
  }
  async function statusesOf(sha) {
    const statuses = new Map()
    for await (const item of pages(`/commits/${sha}/statuses`)) {
      if (item.context?.startsWith('bruma/') && !statuses.has(item.context)) statuses.set(item.context, item)
    }
    return statuses
  }
  async function evidence(task, config, fresh, independent = false) {
    const statuses = await statusesOf(task.kind === 'pr' ? task.head : task.merge)
    if (task.kind === 'pr') return { statuses, result: resumePull(statuses) }
    const pull = await merged(task)
    const result = pull && !eligible(repo, pull, task.branch) ? stop('cancelled', '不接管跨仓、普通草稿或工单的合入')
      : resumePublish(statuses, pull, config.cd, fresh)
    if (independent || result || !pull) return { statuses, pull, result }
    // 关联的 PR 证明合入，不证明经过交付；检查和审查记在 PR head，不在合入 SHA。
    const headStatuses = id(pull.head.sha) ? await statusesOf(pull.head.sha) : new Map()
    const passed = context => headStatuses.get(context)?.state === 'success'
    const ready = passed(REVIEW_STATUS) && (!config.cd.check.length || passed(CHECK_STATUS)) && !resumePull(headStatuses)
    return { statuses, pull, headStatuses, result: ready ? undefined : verify('合入 PR 的交付证据不足') }
  }
  // 给 ship 的写能力限定在当前 PR 的评论和头提交的 CI 状态，不暴露通用 API。
  function ci(task) {
    const comments = `/issues/${task.number}/comments`
    return {
      pull: () => get(`/pulls/${task.number}`), comments: () => pages(comments), statusesOf,
      status: fields => request(`repos/${repo}/statuses/${task.head}`, fields),
      comment: body => request(`repos/${repo}${comments}`, { body }),
    }
  }
  function cd(task, config) {
    if (task.kind === 'publish') return {
      commit: () => get(`/commits/${task.merge}`), statusesOf,
      comments: number => pages(`/issues/${number}/comments`),
      releases: () => pages('/releases'),
      release: (tag, body) => request(`repos/${repo}/releases`, { tag_name: tag, name: tag, body }),
      status: fields => request(`repos/${repo}/statuses/${task.merge}`, fields),
      compare: (sha, version) => get(`/compare/${sha}...${encodeURIComponent(version)}`),
    }
    return { merge: () => request(`repos/${repo}/pulls/${task.number}/merge`, { sha: task.head, merge_method: config.cd.merge }, 'PUT') }
  }
  return { base, remember, pulls, pull, publication, current, evidence, ci, cd }
}
