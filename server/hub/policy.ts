/**
 * 单人版准入规则：只有你本人写的消息能发起工作，而且一律算明确请求；来源表（hub.yml 的 `alerts`）里的告警只算推断，
 * `alertTickets` 里的告警项放开建单，其余先观察、不接。
 */
import type { ActorRef, Policy } from '../core/index.ts'
import { alertRule, isAlertSource, type AlertSources } from './alerts.ts'

export function soloPolicy(owner: ActorRef, alertTickets: readonly string[] = [], sources: AlertSources = {}): Policy {
  const mine = (actor: ActorRef) => actor.source === owner.source && actor.id === owner.id
  const admitted = new Set(alertTickets.map(alertRule))
  const admits = (rules: readonly string[] = []) => rules.length > 0 && rules.every(rule => admitted.has(rule))
  return {
    // 放开了哪些告警项也算在版本里：改了重启后，没判完的按新规则重判。
    version: admitted.size ? `solo-3:${[...admitted].sort().join(',')}` : 'solo-2',
    paused: false,
    evalTimeoutMs: 60_000,
    gate: trigger => trigger.human && mine(trigger.actor)
      ? { admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: 'direct', sender: owner.id } }
      // 告警只由中台自己从事件接口拉进来（见 alerts.ts），没有别的入口能造出这些来源的事件。
      : isAlertSource(sources, trigger.source) && !trigger.human ? { admissible: true, strength: 'inferred',
        basis: { via: 'bot', observation: { mode: admitted.has(alertRule(trigger.threads[0]?.id ?? '')) ? 'auto' : 'observe' } } }
      : { admissible: false, reason: 'notOwner' },
    // 告警开的单，那个告警项还放开着就还算数（重试、你回话接着做）。
    revalidate: mandate => mine(mandate.actor) || (isAlertSource(sources, mandate.actor.source) && admits(mandate.basis.rules)),
    admitsInferred: admits,
  }
}
