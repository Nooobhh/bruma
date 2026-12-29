import { createHash } from 'node:crypto'
/** Worker 调度和交付共用的 GitHub 标记，不加载执行引擎。 */
export const REVIEW_STATUS = 'bruma/review'
export const CHECK_STATUS = 'bruma/check'
export const MERGE_STATUS = 'bruma/merge'
/** 记在合并提交上：上线了是 success，发布或核对没成是 failure（描述里写第几次）。 */
export const PUBLISH_STATUS = 'bruma/publish'
export const EVALUATION_STATUS = 'bruma/evaluation'
export const CONFIRM_STATUS = 'bruma/confirm'
/** 合并后发布（含核对线上版本）最多自动试几次。 */
export const MAX_PUBLISHES = 3
/** 合并后发布没成（失败、超时），隔这么久自动再发一次；最多 MAX_PUBLISHES 次。 */
export const REPUBLISH_MS = 10 * 60_000
/** 审查轮数用完时审查状态说明的结尾：读状态时靠它认出“交给人了”。 */
export const HANDED = '，交给人'
/** 打回时贴在 PR 上的标签：PR 转成草稿在等修。有它的草稿推了新提交由交付转回正式；你自己开的草稿没有它，不碰。 */
export const RETURNED_LABEL = '打回待修'
/** PR 的头分支在本仓库里（不是从别人的分叉开的）：交付只处理这种 PR。 */
export const ownBranch = (repo: string, pull: { head?: { repo?: { full_name?: string } | null } }): boolean =>
  String(pull.head?.repo?.full_name).toLowerCase() === repo.toLowerCase()
/** PR 上贴着打回的标签。 */
export const returnedLabel = (pull: { labels?: { name?: string }[] }): boolean => !!pull.labels?.some(label => label.name === RETURNED_LABEL)

export const evaluatorStatus = (item: { file: string; name: string }): string =>
  'bruma/eval/' + createHash('sha256').update(item.file + '::' + item.name).digest('hex').slice(0, 16)

export function evaluationBlocks(result: { state: string; kind: string; goalRelated: boolean }, baseline?: string): boolean {
  return result.state === 'failed' && (result.kind === 'acceptance' || baseline !== 'failed' || result.goalRelated)
}
