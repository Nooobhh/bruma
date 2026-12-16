/**
 * 把执行点拦截（mac/hooks/guard.mjs）挂到 Claude Code、Codex、Alma 的 hook 配置上，把开发进度同步（mac/hooks/sync.mjs）挂到 Claude Code、Codex 上，
 * 把四件套自审提醒（mac/hooks/docs-check.mjs）挂到 Claude Code 上，或者摘下来。
 * 纯函数：给旧配置、返回新配置；读写文件在 bin/bruma.mjs 里。别人的 hook 原样保留，只认命令里带 GUARD_NAME、SYNC_NAME、DOCS_CHECK_NAME 的是我们的。
 */
import { WAIT_MS } from './sync.mjs'

/** 装好后 guard 所在的位置（相对家目录），也用来认出哪条 hook 是我们的。 */
export const GUARD_PATH = '.local/share/bruma/guard.mjs'
export const GUARD_NAME = 'bruma/guard.mjs'
/** 同步脚本装好后的位置，认法同上。 */
export const SYNC_PATH = '.local/share/bruma/sync.mjs'
export const SYNC_NAME = 'bruma/sync.mjs'
/** 会话开始、你说一句话、一轮结束、会话结束。 */
const SYNC_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']
/** 四件套自审提醒（mac/hooks/docs-check.mjs），只挂 Claude Code。 */
export const DOCS_CHECK_PATH = '.local/share/bruma/docs-check.mjs'
export const DOCS_CHECK_NAME = 'bruma/docs-check.mjs'

const ours = (hook, name) => typeof hook?.command === 'string' && hook.command.includes(name)
const copy = config => (config && typeof config === 'object' && !Array.isArray(config) ? structuredClone(config) : {})

/** 从一组组 hook 里去掉我们的；去掉后空了的组也去掉。 */
function strip(groups, name = GUARD_NAME) {
  return (Array.isArray(groups) ? groups : []).flatMap(group => {
    const hooks = Array.isArray(group?.hooks) ? group.hooks : []
    const kept = hooks.filter(hook => !ours(hook, name))
    return kept.length === hooks.length ? [group] : kept.length ? [{ ...group, hooks: kept }] : []
  })
}
function put(config, event, groups) {
  config.hooks = config.hooks && typeof config.hooks === 'object' ? config.hooks : {}
  if (groups.length) config.hooks[event] = groups
  else delete config.hooks[event]
  return config
}

/** Claude Code（~/.claude/settings.json）和 Codex（~/.codex/hooks.json）写法一样：PreToolUse 里匹配 Bash，超时按秒。 */
export function withPreToolUse(config, command) {
  const next = copy(config)
  return put(next, 'PreToolUse', [...strip(next.hooks?.PreToolUse), { matcher: 'Bash', hooks: [{ type: 'command', command, timeout: 10 }] }])
}
export function withoutPreToolUse(config) {
  const next = copy(config)
  return put(next, 'PreToolUse', strip(next.hooks?.PreToolUse))
}

/** Alma（~/.config/alma/hooks.json）：工具执行前的事件叫 tool.willExecute，matcher 是工具名的正则，超时按毫秒。 */
export function withAlma(config, command) {
  const next = copy(config)
  return put(next, 'tool.willExecute', [...strip(next.hooks?.['tool.willExecute']), { matcher: '^Bash$', hooks: [{ command, timeout: 5000 }] }])
}
export function withoutAlma(config) {
  const next = copy(config)
  return put(next, 'tool.willExecute', strip(next.hooks?.['tool.willExecute']))
}

/**
 * 开发进度同步：Claude Code 和 Codex 的四个会话事件上各挂一条，不限工具所以不写 matcher。
 * `rewake`（只给 Claude Code）：Stop 上再挂一条等打回的（sync.mjs 的 rewake），在后台跑，退出码 2 叫醒会话。
 */
export function withSync(config, command, { rewake = false } = {}) {
  const next = copy(config)
  for (const event of SYNC_EVENTS) {
    const hooks = [{ type: 'command', command, timeout: 10 }]
    if (rewake && event === 'Stop') hooks.push({ type: 'command', command: `${command} --wait`, asyncRewake: true, timeout: WAIT_MS / 1000 + 300 })
    put(next, event, [...strip(next.hooks?.[event], SYNC_NAME), { hooks }])
  }
  return next
}
/** 四件套自审提醒：Claude Code 写文件之后（PostToolUse，Write、Edit、MultiEdit）。 */
export function withDocsCheck(config, command) {
  const next = copy(config)
  return put(next, 'PostToolUse', [...strip(next.hooks?.PostToolUse, DOCS_CHECK_NAME), { matcher: 'Write|Edit|MultiEdit', hooks: [{ type: 'command', command, timeout: 10 }] }])
}
export function withoutDocsCheck(config) {
  const next = copy(config)
  return Array.isArray(next.hooks?.PostToolUse) ? put(next, 'PostToolUse', strip(next.hooks.PostToolUse, DOCS_CHECK_NAME)) : next
}

/** 只动挂过我们那条的事件，别的（哪怕是空列表）原样留着。 */
export function withoutSync(config) {
  const next = copy(config)
  for (const event of SYNC_EVENTS) {
    const groups = next.hooks?.[event]
    const kept = strip(groups, SYNC_NAME)
    if (Array.isArray(groups) && JSON.stringify(kept) !== JSON.stringify(groups)) put(next, event, kept)
  }
  return next
}
