// 四件套自审提醒：只提醒 ~/Project 下的四件套，同一个文件一个会话只提醒一次，规则指向 docs-contract 技能。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { remind } from '../../mac/hooks/docs-check.mjs'

const home = '/Users/x'
const edit = (file, session = 's-1') => ({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: file }, session_id: session })
const context = out => JSON.parse(out).hookSpecificOutput.additionalContext

test('改了 ~/Project 下的四件套：提醒按 docs-contract 自审；同一个文件同一个会话只提醒一次', () => {
  const seen = mkdtempSync(join(tmpdir(), 'bruma-docs-check-'))
  const readme = `${home}/Project/app/README.zh-CN.md`
  const first = remind(edit(readme), { home, seen })
  assert.equal(JSON.parse(first).hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(context(first), /docs-contract/)
  assert.match(context(first), /\[四件套审核\] README\.zh-CN\.md 通过/)
  assert.equal(remind(edit(readme), { home, seen }), '', '同一个会话再改不再提醒')
  assert.match(context(remind(edit(`${home}/Project/app/ROADMAP.md`), { home, seen })), /ROADMAP\.md/, '换个文件照样提醒')
  assert.notEqual(remind(edit(readme, 's-2'), { home, seen }), '', '换个会话照样提醒')
})

test('不提醒：不是四件套、不在 ~/Project 下、输入不对', () => {
  const seen = mkdtempSync(join(tmpdir(), 'bruma-docs-check-'))
  assert.equal(remind(edit(`${home}/Project/app/src/a.ts`), { home, seen }), '')
  assert.equal(remind(edit(`${home}/Project/app/CHANGELOG.md`), { home, seen }), '', 'CHANGELOG 不归四件套了（版本说明由提交生成）')
  assert.equal(remind(edit(`${home}/CLAUDE.md`), { home, seen }), '')
  assert.equal(remind(edit(`${home}/Projects/app/README.md`), { home, seen }), '')
  assert.equal(remind({}, { home, seen }), '')
  assert.equal(remind(null, { home, seen }), '')
})
