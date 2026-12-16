/** guard.mjs 的类型：执行方（TypeScript）用到按线程查项目目录（检查 Alma 接口时和拦截规则用同一份）、统筹的登记，ship 用到标题的规矩和统筹的登记。 */
export function almaWorkspace(threadId: string, base?: string, send?: typeof fetch): Promise<string | undefined>
export const TITLE_HINT: string
export function titleProblem(title: string): string | null
/** 统筹派到这台 Mac 的 herdr 里的子会话：`ref` 是它（`herdr:hc:t7p`），`lead` 是开它的统筹，`archived` 是统筹标成了做完，`created` 是开出来的时间（毫秒）。 */
export interface LeadThread { ref: string; lead: string; archived: boolean; created: number }
export const LEADS: string
export function leadThreads(file?: string): LeadThread[]
export function terminalOf(ref: string | undefined): string | undefined
/** 谁派的活：统筹、派活登记（`dispatchOf`）、父终端（`parent`）依次看；返回终端（`t37`）。 */
export function dispatcherOf(worker: string, deps: { threads?: () => LeadThread[]; dispatchOf(key: string): { dispatcher: string } | undefined; parent(pane: string): Promise<string | undefined> }): Promise<string | undefined>
