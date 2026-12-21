// GitHub 展示结论，不能从评论或状态构造批准。授权只属于做出裁决的常驻实例和未变化的目标。
import { createHash, randomUUID } from 'node:crypto'
import { CONFIRM_STATUS } from './evidence.ts'

export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function receipt(task, reason, ref, testId, detail) {
  const id = fingerprint([task.repo, task.number, task.head, task.base, task.branch, task.revision, reason, ref, testId, detail])
  return { id, context: testId ? `${CONFIRM_STATUS}/${id.slice(0, 16)}` : CONFIRM_STATUS }
}

// 只复核已合并 PR 的历史结论，不参与开放 PR 的授权。
export function recorded(task, statuses) {
  return (reason, ref, testId, detail) => {
    const { id, context } = receipt(task, reason, ref, testId, detail)
    const row = statuses.get(context)
    if (row?.state !== 'success' || !row.description?.startsWith(`#${task.number} 本机批准 ${id} `)) return { state: 'verify', reason: '缺少合入时的逐项裁决记录' }
  }
}

export function decisions(now) {
  const choices = new Map()
  function decide(task, id, choice) {
    if (task.state !== 'manual' || !id || task.decision?.id !== id || !['approve', 'reject'].includes(choice)) throw Error('不是当前待裁决项')
    if (now() >= task.decision.expires) throw Error('裁决已过期，请重新核对')
    const item = choices.get(task.decision.binding)
    if (item?.id !== id) throw Error('不是当前待裁决项')
    item.choice = choice
  }
  function gate({ task, evidence, remote, write, token }) {
    return async (reason, ref, testId, detail) => {
      const { id: binding, context } = receipt(task, reason, ref, testId, detail)
      const key = fingerprint([binding, token])
      for (const [id, item] of choices) if (item.expires <= now()) choices.delete(id)
      if (!choices.has(key)) choices.set(key, { id: randomUUID(), expires: now() + 3600_000 })
      const answer = choices.get(key), { choice } = answer
      const state = choice === 'approve' ? 'success' : choice === 'reject' ? 'failure' : 'pending'
      const label = choice === 'approve' ? '本机批准' : choice === 'reject' ? '本机拒绝' : '待本机裁决'
      const description = [...`#${task.number} ${label} ${binding} ${reason}${testId ? `：${testId}` : ''}`].slice(0, 140).join('')
      const old = evidence.statuses.get(context)
      if (old?.description !== description || old.state !== state) {
        const fields = { context, state, description }
        await write(() => remote.status(fields), context)
        evidence.statuses.set(context, fields)
      }
      if (state !== 'success' || now() >= answer.expires) return { state: 'manual', reason: `${label}：${reason}${testId ? ` ${testId}` : ''}`,
        decision: { id: answer.id, binding: key, reason, ref, testId, expires: answer.expires } }
    }
  }
  return { gate, decide }
}
