// GitHub 展示结论，不能从评论或状态构造批准。裁决落盘在 Worker 本机数据目录并严格绑定目标与证据。
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CONFIRM_STATUS } from './evidence.ts'

export const decisionsFile = settingsPath => join(dirname(settingsPath), 'decisions.json')
export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function receipt(task, reason, ref, testId, detail) {
  const id = fingerprint([task.repo, task.number, task.head, task.base, task.branch, task.revision, reason, ref, testId, detail])
  return { id, context: testId ? `${CONFIRM_STATUS}/${id.slice(0, 16)}` : CONFIRM_STATUS }
}

function decisionKind(reason) {
  if (reason === '评估争议') return 'dispute'
  if (reason === '复测失败') return 'repeat-failure'
  return 'confirm-path'
}

function evidenceSummary(detail) {
  if (typeof detail !== 'string' || !detail.trim()) return undefined
  const marker = '<!-- bruma:dispute -->'
  let text = detail
  if (detail.startsWith(marker)) {
    try {
      const parsed = JSON.parse(detail.slice(marker.length))
      if (typeof parsed?.evidence === 'string' && parsed.evidence.trim()) text = parsed.evidence
    } catch {}
  }
  return text.trim().slice(0, 500)
}

// 只复核已合并 PR 的历史结论，不参与开放 PR 的授权。
export function recorded(task, statuses) {
  return (reason, ref, testId, detail) => {
    const { id, context } = receipt(task, reason, ref, testId, detail)
    const row = statuses.get(context)
    if (row?.state !== 'success' || !row.description?.startsWith(`#${task.number} 本机批准 ${id} `)) return { state: 'verify', reason: '缺少合入时的逐项裁决记录' }
  }
}

function loadStore(storePath) {
  const choices = new Map()
  if (!storePath) return choices
  let raw
  try { raw = readFileSync(storePath, 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return choices
    throw new Error(`读取裁决记录失败（${storePath}）：${error.message}`)
  }
  let parsed
  try { parsed = JSON.parse(raw) }
  catch { throw new Error(`裁决记录损坏，请核对 ${storePath}`) }
  if (parsed?.version !== 1 || !Array.isArray(parsed.decisions)) throw new Error(`裁决记录格式无效，请核对 ${storePath}`)
  for (const item of parsed.decisions) {
    if (!item || typeof item.id !== 'string' || typeof item.binding !== 'string' || !Number.isFinite(item.expires)) continue
    if (item.choice !== null && item.choice !== undefined && !['approve', 'reject'].includes(item.choice)) continue
    choices.set(item.binding, item)
  }
  return choices
}

function saveStore(storePath, choices) {
  if (!storePath) return
  mkdirSync(dirname(storePath), { recursive: true, mode: 0o700 })
  const temp = `${storePath}.${randomUUID()}.tmp`
  const payload = JSON.stringify({ version: 1, decisions: [...choices.values()] }, null, 2) + '\n'
  writeFileSync(temp, payload, { mode: 0o600, flag: 'wx' })
  try { renameSync(temp, storePath) } catch (error) { unlinkSync(temp); throw error }
}

export function decisions(now, storePath) {
  const choices = loadStore(storePath)
  const prune = () => {
    let changed = false
    for (const [key, item] of choices) {
      if (item.expires <= now()) { choices.delete(key); changed = true }
    }
    return changed
  }
  // 补发与合并前裁决分开，GitHub 状态不能替代本机凭据。先落盘再让在途计划读到。
  function backfill(binding) {
    const item = choices.get(binding)
    if (item?.kind === 'backfill' && item.choice === 'approve' && item.expires > now()) return item
  }
  function saveBackfill(item) {
    prune()
    const next = new Map(choices).set(item.binding, item)
    saveStore(storePath, next)
    choices.set(item.binding, item)
  }
  function confirmBackfill({ repo, branch, merge, environment, revision, number, backfill: binding }) {
    if (!binding || backfill(binding)) throw Error('补发确认无效或已确认')
    saveBackfill({ id: randomUUID(), kind: 'backfill', choice: 'approve', binding, repo, branch, merge, environment: environment ?? 'default',
      revision, number, decidedAt: new Date(now()).toISOString(), expires: now() + 24 * 3600_000 })
  }
  function decide(task, id, choice) {
    if (task.state !== 'manual' || !id || task.decision?.id !== id || !['approve', 'reject'].includes(choice)) throw Error('不是当前待裁决项')
    if (now() >= task.decision.expires) throw Error('裁决已过期，请重新核对')
    const item = choices.get(task.decision.binding)
    if (item?.id !== id) throw Error('不是当前待裁决项')
    item.choice = choice
    item.decidedAt = new Date(now()).toISOString()
    saveStore(storePath, choices)
  }
  function gate({ task, evidence, remote, write }) {
    return async (reason, ref, testId, detail) => {
      const { id: binding, context } = receipt(task, reason, ref, testId, detail)
      let dirty = prune()
      if (!choices.has(binding)) {
        const summary = evidenceSummary(detail)
        choices.set(binding, {
          id: randomUUID(),
          binding,
          repo: task.repo,
          number: task.number,
          pr: `${task.repo}#${task.number}`,
          url: `https://github.com/${task.repo}/pull/${task.number}`,
          head: task.head,
          base: task.base,
          branch: task.branch,
          revision: task.revision,
          kind: decisionKind(reason),
          reason,
          ...(ref ? { ref } : {}),
          ...(testId ? { testId } : {}),
          ...(summary ? { evidence: summary } : {}),
          choice: null,
          createdAt: new Date(now()).toISOString(),
          decidedAt: null,
          expires: now() + 3600_000,
        })
        dirty = true
      }
      if (dirty) saveStore(storePath, choices)
      const answer = choices.get(binding), { choice } = answer
      const state = choice === 'approve' ? 'success' : choice === 'reject' ? 'failure' : 'pending'
      const label = choice === 'approve' ? '本机批准' : choice === 'reject' ? '本机拒绝' : '待本机裁决'
      const description = [...`#${task.number} ${label} ${binding} ${reason}${testId ? `：${testId}` : ''}`].slice(0, 140).join('')
      const old = evidence.statuses.get(context)
      if (old?.description !== description || old.state !== state) {
        const fields = { context, state, description }
        await write(() => remote.status(fields), context)
        evidence.statuses.set(context, fields)
      }
      if (state !== 'success' || now() >= answer.expires) {
        return {
          state: 'manual',
          reason: `${label}：${reason}${testId ? ` ${testId}` : ''}`,
          decision: {
            id: answer.id,
            binding,
            kind: answer.kind,
            reason,
            ...(ref ? { ref } : {}),
            ...(testId ? { testId } : {}),
            ...(answer.evidence ? { evidence: answer.evidence } : {}),
            choice: answer.choice,
            expires: answer.expires,
          },
        }
      }
    }
  }
  const list = () => {
    prune()
    return [...choices.values()]
  }
  return { gate, decide, list, backfill, confirmBackfill, saveBackfill }
}
