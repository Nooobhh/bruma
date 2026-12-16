/**
 * 通知第一行开头的项目标记：手机上先看到是哪个项目的事，PR 的带上编号。归不到项目的通知不加。
 * 中台和执行方发的通知都用它，写法只有这一份。
 */
export const tag = (project: string | undefined, pr?: number): string => project ? `【${project}${pr ? ` #${pr}` : ''}】` : ''
/** 执行方只知道仓库时用仓库名当项目名：owner/name 取 name。 */
export const repoName = (repo: string): string => repo.split('/').pop() ?? repo

/**
 * PR 现在的状态给的颜色：success 上线了；warning 出了问题、会自己接着走；failure 要你动手（飞书上 @你）；muted 关掉了、没合并；info 别的（交付中）。
 * 飞书上一个 PR 一张主卡，主卡跟着状态换颜色；这个 PR 的通知回复在主卡的话题里。
 */
export type Tone = 'success' | 'warning' | 'failure' | 'muted' | 'info'
export const TONES: readonly Tone[] = ['success', 'warning', 'failure', 'muted', 'info']
/**
 * 飞书上 PR 主卡要显示的：执行方报交付进度（`POST /prs`）、发 PR 通知时带上。`status` 是现在到哪一步了，
 * `summary` 是 PR 说明，开主卡时发进话题当“这次合并的内容”。颜色另给（`tone`）。
 */
export interface PrState { project: string; title: string; url: string; branch?: string; status: string; summary?: string }
