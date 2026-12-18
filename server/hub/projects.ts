/** 项目登记表：研判“属于哪个项目”的选项和执行方的工作目录都从这里来。 */
import type { Agent } from '../../shared/agents.ts'

export interface Project {
  name: string
  /** 给研判看的一句话说明。 */
  description: string
  /** 代码所在的机器，例如 mac。 */
  host: string
  /** 该机器上的仓库路径。 */
  path: string
  /** GitHub 仓库，写成 owner/name。 */
  repo?: string
  /** 这个项目的 herdr 会话默认用哪个 agent；不写用中台配置里的默认。 */
  agent?: Agent
  /** 是否启用 Bruma 自动交付；缺失的旧登记按未启用处理。 */
  delivery?: boolean
}
