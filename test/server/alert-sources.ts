/** 测试用的告警来源表：路由服务六项、站外探活一项（真的来源表写在 hub.yml 的 alerts 里）。 */
import type { AlertSources } from '../../server/hub/alerts.ts'

export const ROUTER = 'acme-router'
export const PROBE = 'acme-probe'
export const SOURCES: AlertSources = {
  [ROUTER]: { name: '路由服务 acme-router', tickets: {
    error_rate: 'acme-router', success_rate: 'acme-router', cycle_failed: 'acme-router', fault_unclassified: 'acme-router',
    body_buffer: 'fork-api', backup_failed: 'acme',
  } },
  [PROBE]: { name: '站外探活', tickets: { site_down: 'acme' } },
}
