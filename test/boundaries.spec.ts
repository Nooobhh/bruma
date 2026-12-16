/**
 * 仓库按部署位置分目录的边界：server/ 部署到服务器，mac/ 只在 Mac 上跑，两边都用的放 shared/。
 * bin/ 是入口，两边都能引用；测试不受限。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const files = (dir: string): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
  const path = join(dir, entry.name)
  return entry.isDirectory() ? files(path) : /\.(ts|mts|mjs|js)$/.test(entry.name) ? [path] : []
})
const SPEC = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"]+)\1/g
/** 一个文件引用的东西：相对路径解成仓库里的路径，node: 和包名原样。 */
const imports = (file: string): string[] => [...readFileSync(join(ROOT, file), 'utf8').matchAll(SPEC)]
  .map(match => match[2]!).map(spec => spec.startsWith('.') ? normalize(join(dirname(file), spec)) : spec)
/** `dir` 下引用了 `bad` 的地方，写成“文件 → 引用的东西”。 */
const offending = (dir: string, bad: (target: string) => boolean): string[] => {
  const found = files(dir)
  expect(found.length).toBeGreaterThan(0)
  return found.flatMap(file => imports(file).filter(bad).map(target => `${file} → ${target}`))
}

describe('目录边界', () => {
  it('server/ 和 mac/ 互不引用，共用的只经 shared/', () => {
    expect(offending('server', target => target.startsWith('mac/'))).toEqual([])
    expect(offending('mac', target => target.startsWith('server/'))).toEqual([])
    expect(offending('shared', target => target.startsWith('server/') || target.startsWith('mac/'))).toEqual([])
  })

  it('收件服务只用 Node 自带模块和它自己：那台不装依赖', () => {
    expect(offending('server/inbox', target => !target.startsWith('node:') && !target.startsWith('server/inbox/'))).toEqual([])
  })

  it('核心域只引用它自己和 Node 自带模块，适配代码接在外面', () => {
    expect(offending('server/core', target => !target.startsWith('node:') && !target.startsWith('server/core/'))).toEqual([])
  })
})
