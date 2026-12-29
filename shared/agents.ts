/** 项目 project.yml 支持的 `agent` 取值。 */
export const AGENTS = ['claude', 'codex'] as const
export type Agent = typeof AGENTS[number]

export class RulesError extends Error {}
const isAgent = (value: unknown): value is Agent => AGENTS.includes(value as Agent)

export function parseAgent(value: unknown, where: string): Agent {
  if (!isAgent(value)) throw new RulesError(`${where}只能写 ${AGENTS.join(' 或 ')}`)
  return value
}
