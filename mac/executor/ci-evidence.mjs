// 证据只归一个 PR。状态在 head 上，说明含完整 base 和配置版本；逐例证据再绑定测试原件。
import { createHash } from 'node:crypto'
import { CHECK_STATUS, REVIEW_STATUS, CONFIRM_STATUS, evaluatorStatus, HANDED } from './evidence.ts'
import { FULL_LABEL, LANE_NAME, LANE_STATUS, laneOf, matches } from './lanes.ts'

export const evalRef = task => `refs/bruma/eval/${task.number}`
export const caseId = item => `${item.file}::${item.name}`
const tuple = task => `${task.head}\0${task.base}\0${task.revision}`
export const mark = task => `#${task.number} ${createHash('sha256').update(tuple(task)).digest('hex').slice(0, 24)}`
const bound = (task, ref) => `${mark(task)} ${createHash('sha256').update(ref).digest('hex').slice(0, 12)}`
const prefix = '<!-- bruma:eval -->\n'
const dispute = '<!-- bruma:dispute -->'
const stop = (state, reason) => ({ state, reason })

export function deliveryLane(rules, changes, confirmPaths = [], labels = []) {
  const confirm = [...new Set([...rules.confirm, ...confirmPaths])]
  const risk = confirm.filter(pattern => changes.some(c => matches(pattern, c.path)))
  const base = laneOf({ ...rules, confirm }, changes)
  const forced = labels?.some(label => (typeof label === 'string' ? label : label?.name) === FULL_LABEL)
  const lane = forced && base.lane !== 'full'
    ? { ...base, lane: 'full', reason: `贴了${FULL_LABEL}标签（按规则是${LANE_NAME[base.lane]}：${base.reason}）` }
    : base
  return { ...lane, risk }
}

export const laneProof = (task, lane) => `${mark(task)} ${LANE_NAME[lane]}，免评估`
export const lanePassed = (task, statuses, lane) => {
  const expected = laneProof(task, lane)
  return statuses.get(LANE_STATUS)?.state === 'success' && statuses.get(LANE_STATUS).description === expected &&
    statuses.get(REVIEW_STATUS)?.state === 'success' && statuses.get(REVIEW_STATUS).description === expected
}

export function reconcileCI(task, project, { statuses, result }) {
  if (result?.state === 'manual' && !statuses.get(REVIEW_STATUS)?.description?.startsWith('#')) return result
  const confirm = statuses.get(CONFIRM_STATUS)
  if (result?.state === 'failed' || (confirm && confirm.state !== 'success' && result)) return result
  if (!project.config.ci.check.length) return stop('paused', '请指定 ci.check 或定义 test 阶段')
  const check = statuses.get(CHECK_STATUS)
  if (check?.state === 'failure' && check.description?.startsWith(mark(task) + ' ')) return stop('repair', check.description.slice(mark(task).length + 1))
  const review = statuses.get(REVIEW_STATUS)
  if (review?.state === 'error' && review.description?.startsWith(mark(task) + ' ')) return stop('verify', review.description.slice(mark(task).length + 1))
  if (!project.config.ci.evaluate && checkPassed(task, statuses)) return stop('verify', '普通检查已通过，未配置 ci.evaluate，没有评估证据')
}
export const checkPassed = (task, statuses) => statuses.get(CHECK_STATUS)?.state === 'success' && statuses.get(CHECK_STATUS).description === `${mark(task)} 检查通过`
export const retryableContext = (task, statuses) => {
  const prefix = mark(task) + ' '
  const check = statuses.get(CHECK_STATUS), review = statuses.get(REVIEW_STATUS)
  if (check?.state === 'failure' && check.description?.startsWith(prefix)) return CHECK_STATUS
  if (review?.state === 'error' && review.description?.startsWith(prefix) && checkPassed(task, statuses)) return REVIEW_STATUS
}

export function evidenceIO({ task, remote, evidence: { statuses }, write }) {
  async function status(context, state, description) {
    const fields = { context, state, description: [...description].slice(0, 140).join('') }
    const old = statuses.get(context)
    if (old?.description === fields.description && old.state === state) return
    await write(() => remote.status(fields), context)
    statuses.set(context, fields)
  }
  return {
    check: failure => status(CHECK_STATUS, failure ? 'failure' : 'success', `${mark(task)} ${failure || '检查通过'}`),
    async checkFailure({ task: source, check, reason, summary, log }) {
      const header = '<!-- bruma:check -->\n' + JSON.stringify({ head: source.head, base: source.base, revision: source.revision }) + '\n'
      for await (const { body } of remote.comments()) if (typeof body === 'string' && body.startsWith(header)) return
      const unique = [...new Set(summary)]
      const failedStep = unique.find(line => /第 \d+ 步失败（退出码 \d+）/.test(line))
      const selected = failedStep && unique.length > 8 ? [...unique.filter(line => line !== failedStep).slice(0, 7), failedStep] : unique.slice(0, 8)
      const lines = selected.map(line => `- ${line}`)
      lines.push(`复现：boxci run ${check.join(' ')}`)
      if (log) lines.push(`完整日志：\`${log}\``)
      const publicReason = reason.replace(/，复现：boxci run .*$/, '')
      await write(() => remote.comment(header + [publicReason, '失败摘要：', ...lines].join('\n\n')), '检查失败评论')
    },
    async lane(kind) {
      const description = laneProof(task, kind)
      await status(LANE_STATUS, 'success', description)
      await status(REVIEW_STATUS, 'success', description)
    },
    insufficient: reason => status(REVIEW_STATUS, 'error', `${mark(task)} ${reason}`),
    async disputed(ref, ids) {
      await status(REVIEW_STATUS, 'failure', `${bound(task, ref)} 争议${HANDED}`)
      return stop('manual', `争议待逐项裁决：${ids.join('、')}`)
    },
    async record(ref, results, repeated, stage, existing, recheck) {
      const stamp = bound(task, ref)
      const failures = results.filter(r => r.blocked)
      for (const row of results) await status(evaluatorStatus(row), row.blocked ? 'failure' : 'success', `${stamp} ${row.code}`)
      const state = failures.length ? repeated ? 'manual' : 'repair' : 'success'
      const reason = state === 'manual' ? `复测失败${HANDED}` : state === 'repair' ? '评估未过' : '评估通过'
      const summary = { head: task.head, base: task.base, revision: task.revision, ref, state }
      const header = prefix + JSON.stringify(summary) + '\n'
      if (!existing.some(body => body.startsWith(header))) {
        const lines = results.map(r => `- ${r.id}：基线 ${r.baseline}，合并 ${r.state}（${r.code}）` +
          (r.blocked ? `\n  场景：${r.scenario}；期望：${r.expect}；断言：${r.detail.split('\n').find(s => /assert|expect/i.test(s))?.trim().slice(0, 240) ?? '失败'}` : ''))
        if (failures.length) lines.push(`在临时检出合并上述 base 和 head 后复现：\n\n    git fetch origin ${evalRef(task)}\n    git checkout FETCH_HEAD -- ${failures.map(r => `'${r.file.replaceAll("'", "'\\''")}'`).join(' ')}\n    git -c user.name=Bruma -c user.email=bruma@localhost commit -m 'test: reproduce'\n    boxci run ${stage} --config "<主仓库>/.bruma/project.yml"`)
        await write(() => remote.comment(header + [reason, ...lines].join('\n\n')), '评估评论')
      }
      const pending = await recheck()
      if (pending) return pending
      await status(REVIEW_STATUS, failures.length ? 'failure' : 'success', `${stamp} ${reason}`)
      return stop(state, reason)
    },
  }
}

// 评论是索引，不是裁决。恢复必须逐项核对对应提交上的状态，不能靠评论、单个 review 或内存放行。
export async function history({ task, evidence, remote, gate }, ref, cases, originalHead) {
  const bodies = [], records = [], disputed = new Map()
  for await (const { body } of remote.comments()) {
    if (typeof body !== 'string') continue
    if (body.startsWith(dispute) || body.startsWith(prefix)) bodies.push(body)
    if (body.startsWith(prefix)) {
      let record
      try { record = JSON.parse(body.slice(prefix.length).split('\n')[0]) } catch { continue }
      if (record?.ref === ref && /^[a-f0-9]{40}$/.test(record.head)) records.push(record)
    }
  }
  const heads = new Set([task.head, originalHead, ...records.map(r => r.head)])
  for (const body of bodies) {
    if (!body.startsWith(dispute)) continue
    let value
    try { value = JSON.parse(body.slice(dispute.length)) } catch { continue }
    if (value?.pr === `${task.repo}#${task.number}` && heads.has(value.head) && value.evalRef === evalRef(task) &&
        (!value.ref || value.ref === ref) && value.evidence?.trim?.() && cases.some(c => caseId(c) === value.test?.testId)) disputed.set(value.test.testId, body)
  }
  const result = { bodies, disputed: [...disputed.keys()], waived: new Set() }
  if (gate) {
    for (const [id, body] of disputed) {
      const pending = await gate('评估争议', ref, id, body)
      if (pending) return { ...result, pending }
      result.waived.add(id)
    }
    result.disputed = []
  }
  for (const record of records.reverse()) {
    const sameHead = record.head === task.head
    const statuses = sameHead ? evidence.statuses : await remote.statusesOf(record.head)
    const source = { ...task, ...record, number: task.number }
    const stamp = bound(source, ref)
    const review = statuses.get(REVIEW_STATUS)
    if (!checkPassed(source, statuses) || !review?.description?.startsWith(stamp + ' ')) continue
    const rows = cases.map(c => statuses.get(evaluatorStatus(c)))
    if (rows.some(row => !['success', 'failure'].includes(row?.state) || !row.description?.startsWith(stamp + ' '))) continue
    const failed = cases.filter((c, i) => rows[i].state === 'failure' && !result.waived.has(caseId(c)))
    const exact = sameHead && source.base === task.base && source.revision === task.revision
    if (failed.length && review.state === 'failure' && review.description.endsWith(HANDED) && !review.description.endsWith(` 争议${HANDED}`)) {
      if (!gate) return { ...result, done: stop('manual', '等待人工裁决') }
      for (const c of failed) {
        const pending = await gate('复测失败', ref, caseId(c), record.head)
        if (pending) return { ...result, pending }
      }
      return exact ? { ...result, done: stop('success', '复测失败项已逐项裁决') } : result
    }
    if (exact && !failed.length && result.waived.size && review.state === 'failure') return { ...result, done: stop('success', '争议已裁决，其余检查通过') }
    // 换基线必须重跑全部用例，但不能因此多给作者一轮自动修复。
    if (!sameHead && failed.length && review.state === 'failure') result.previousFailures = failed.map(caseId)
    if (source.base !== task.base || source.revision !== task.revision) break
    if (sameHead && review.state === 'success' && !failed.length) return { ...result, done: stop('success', '已核实检查和逐例证据') }
    if (failed.length && review.state === 'failure') return sameHead ? { ...result, done: stop('repair', '等待新提交复测') } : { ...result, failed }
    if (review.state === 'success' && !failed.length) break
  }
  return result
}
