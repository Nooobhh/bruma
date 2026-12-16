/**
 * 只留本机、不进 git 的项目文档（~/CLAUDE.md 文档契约）。工单、打回修复的 worktree 开在仓库外面，
 * Claude Code 顺着目录往上找不到主目录的 CLAUDE.md，Codex 只从 worktree 的 git 根找：从主目录软链过去。
 * CLAUDE.md 点名的方案在 docs/specs 里，整个目录一起链；它要 `.gitignore` 写成不带末尾斜杠的 `docs/specs`，
 * 带斜杠的规则只匹配真目录、匹配不到软链（下面只链 git 忽略的，所以写成带斜杠的仓库不会链）。
 */
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const LOCAL_DOCS = ['CLAUDE.md', 'ROADMAP.md', 'docs/specs']

/**
 * 把主目录的这几份软链进 `worktree`，返回链了哪些。只链 git 忽略的：还跟踪在 git 上的（没迁移的仓库）检出里本来就有，
 * 没忽略的链过去会让 worktree 有未跟踪的文件、清理时当成没做完。worktree 里已经有的不覆盖；链不上不挡开工。
 */
export async function linkLocalDocs(git: (args: string[]) => Promise<string>, main: string, worktree: string): Promise<string[]> {
  const linked: string[] = []
  for (const name of LOCAL_DOCS) {
    if (!existsSync(join(main, name))) continue
    if (!await git(['-C', worktree, 'check-ignore', '-q', name]).then(() => true, () => false)) continue
    try { mkdirSync(dirname(join(worktree, name)), { recursive: true }); symlinkSync(join(main, name), join(worktree, name)); linked.push(name) } catch {}
  }
  return linked
}
