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
describe('目录边界', () => {
  it('shared/ 不反向引用 mac/ 或 bin/', () => {
    const shared = files('shared')
    expect(shared.length).toBeGreaterThan(0)
    const violations = shared.flatMap(file => imports(file)
      .filter(target => target.startsWith('mac/') || target.startsWith('bin/'))
      .map(target => `${file} → ${target}`))
    expect(violations).toEqual([])
  })
})
