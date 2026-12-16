/**
 * 个人的 GitHub 账号只放本机设置（executor.json 的 owners），不写进代码、测试和文档：
 * 别人照着用会建到、认成别人的账号下。只有指向项目自己的地方带它：仓库链接、LICENSE、Bruma.app 的 LaunchAgent 标签。
 * 账号从 README 的仓库链接里取，这个测试自己不写它。只留本机、不进 git 的文件不查。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
/** worktree 里的 .git 是个文件，写着主仓库的路径。 */
const SKIP = new Set(['node_modules', '.git', '.worktrees', '.runtime', '.claude', '.DS_Store'])
/** 只留本机的开发文档（.gitignore 里的）。 */
const LOCAL = new Set(['CLAUDE.md', 'ROADMAP.md', 'VERSION', 'docs/specs'])

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const path = join(dir, entry.name)
  if (LOCAL.has(relative(ROOT, path)) || SKIP.has(entry.name)) return []
  if (entry.isDirectory()) return walk(path)
  return entry.isFile() ? [path] : []
})

describe('GitHub 账号', () => {
  it('只出现在项目自己的地址里', () => {
    const account = /https:\/\/github\.com\/([^/]+)\/bruma\/releases/.exec(readFileSync(join(ROOT, 'README.md'), 'utf8'))?.[1]
    expect(account).toBeTruthy()
    const own = new RegExp(`github\\.com/${account}/bruma(?![\\w-])|io\\.github\\.${account!.toLowerCase()}\\.bruma`, 'gi')
    const files = walk(ROOT).filter(file => relative(ROOT, file) !== 'LICENSE')
    expect(files.length).toBeGreaterThan(100)
    const found = files.flatMap(file => readFileSync(file, 'utf8').split('\n')
      .map((line, index) => line.replace(own, '').toLowerCase().includes(account!.toLowerCase()) ? `${relative(ROOT, file)}:${index + 1}` : '')
      .filter(Boolean))
    expect(found).toEqual([])
  })
})
