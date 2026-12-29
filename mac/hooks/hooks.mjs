/** 只修改 Bruma 自己的条目，读写配置在 bin/bruma.mjs。 */
/** 装好后 guard 所在的位置（相对家目录），也用来认出哪条 hook 是我们的。 */
export const GUARD_PATH = '.local/share/bruma/guard.mjs'
export const GUARD_NAME = 'bruma/guard.mjs'
/** 仅用于卸载旧版本的会话同步 hook。 */
const SYNC_NAME = 'bruma/sync.mjs'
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

/** 仅清理早期安装的 Alma 拦截。 */
export function withoutAlma(config) {
  const next = copy(config)
  return put(next, 'tool.willExecute', strip(next.hooks?.['tool.willExecute']))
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

/** 只动挂过我们同步脚本的事件，别的（哪怕是空列表）原样留着。 */
export function withoutSync(config) {
  const next = copy(config)
  for (const event of SYNC_EVENTS) {
    const groups = next.hooks?.[event]
    const kept = strip(groups, SYNC_NAME)
    if (Array.isArray(groups) && JSON.stringify(kept) !== JSON.stringify(groups)) put(next, event, kept)
  }
  return next
}
