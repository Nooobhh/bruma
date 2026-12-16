// 只留本机的 CLAUDE.md、ROADMAP、docs/specs 链进仓库外的 worktree：用真的 git 跑。
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { linkLocalDocs } from '../../mac/executor/local-docs.ts'

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const run = async (args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** 主目录 + 仓库外的一个 worktree；`ignore` 写进 .gitignore，`tracked` 提交进 git，`local` 只放在主目录。 */
function repo(ignore: string[], tracked: Record<string, string>, local: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bruma-local-docs-')))
  const main = join(root, 'app')
  execFileSync('mkdir', [main])
  git(main, 'init', '-q')
  writeFileSync(join(main, '.gitignore'), ignore.map(line => `${line}\n`).join(''))
  for (const [name, text] of Object.entries(tracked)) writeFileSync(join(main, name), text)
  git(main, 'add', '-A'); git(main, 'commit', '-qm', 'chore: init')
  for (const [name, text] of Object.entries(local)) { mkdirSync(dirname(join(main, name)), { recursive: true }); writeFileSync(join(main, name), text) }
  const worktree = join(root, 'work')
  git(main, 'worktree', 'add', '-q', worktree)
  return { main, worktree }
}

describe('只留本机的文档链进 worktree', () => {
  it('迁移过的仓库：CLAUDE.md、ROADMAP、docs/specs 链进去，读到的是主目录那份，worktree 照样干净、git add 也带不进去；再链一次不重复，clean -fdx 只删链接', async () => {
    const { main, worktree } = repo(['CLAUDE.md', 'ROADMAP.md', 'docs/specs'], { 'app.js': '1\n' }, { 'CLAUDE.md': '# app\n', 'ROADMAP.md': '# roadmap\n', 'docs/specs/plan.md': '# plan\n' })
    expect(await linkLocalDocs(run, main, worktree)).toEqual(['CLAUDE.md', 'ROADMAP.md', 'docs/specs'])
    expect(lstatSync(join(worktree, 'CLAUDE.md')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(worktree, 'CLAUDE.md'), 'utf8')).toBe('# app\n')
    expect(readFileSync(join(worktree, 'docs/specs/plan.md'), 'utf8')).toBe('# plan\n')
    expect(git(worktree, 'status', '--porcelain')).toBe('')
    git(worktree, 'add', '-A')
    expect(git(worktree, 'diff', '--cached', '--name-only')).toBe('')
    expect(await linkLocalDocs(run, main, worktree)).toEqual([])
    git(worktree, 'clean', '-fdxq')
    expect(readFileSync(join(main, 'CLAUDE.md'), 'utf8')).toBe('# app\n')
    expect(readFileSync(join(main, 'docs/specs/plan.md'), 'utf8')).toBe('# plan\n')
    expect(await linkLocalDocs(run, main, worktree)).toEqual(['CLAUDE.md', 'ROADMAP.md', 'docs/specs'])
  })

  it('.gitignore 写的是带斜杠的 docs/specs/：它匹配不到软链，docs/specs 不链（链了 git add 会把链接带进去）', async () => {
    const { main, worktree } = repo(['CLAUDE.md', 'ROADMAP.md', 'docs/specs/'], { 'app.js': '1\n' }, { 'CLAUDE.md': '# app\n', 'docs/specs/plan.md': '# plan\n' })
    expect(await linkLocalDocs(run, main, worktree)).toEqual(['CLAUDE.md'])
    expect(git(worktree, 'status', '--porcelain')).toBe('')
  })

  it('还没迁移的仓库：跟踪着的检出里本来就有，不动；没忽略的不链（链了 worktree 就有未跟踪的文件，清理当成没做完）', async () => {
    const { main, worktree } = repo([], { 'CLAUDE.md': '# tracked\n' }, { 'ROADMAP.md': '# roadmap\n' })
    expect(await linkLocalDocs(run, main, worktree)).toEqual([])
    expect(lstatSync(join(worktree, 'CLAUDE.md')).isSymbolicLink()).toBe(false)
    expect(git(worktree, 'status', '--porcelain')).toBe('')
  })

  it('主目录没有的不链', async () => {
    const { main, worktree } = repo(['CLAUDE.md', 'ROADMAP.md'], { 'app.js': '1\n' }, { 'CLAUDE.md': '# app\n' })
    expect(await linkLocalDocs(run, main, worktree)).toEqual(['CLAUDE.md'])
  })
})
