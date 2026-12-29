import { posix } from 'node:path'

function missing(message) {
  const pkg = /^(?:cannot find package ["']([^"']+)["']|no required module provides package ([\w./-]+))(?:[;\s]|$)/.exec(message)
  if (pkg) return { path: pkg[1] ?? pkg[2] }
  const symbol = /^undefined: (?:(\w+)\.)?(\w+)$/.exec(message)
  if (symbol) return { alias: symbol[1], name: symbol[2] }
  const field = /^unknown field (\w+) in struct literal of type \*?(?:(\w+)\.)?(\w+)$/.exec(message)
  if (field) return { alias: field[2], owner: field[3], name: field[1], field: true }
  const member = /\(type \*?(?:(\w+)\.)?(\w+) has no field or method (\w+)\)$/.exec(message)
  if (member) return { alias: member[1], owner: member[2], name: member[3], method: true }
}

function declares(text, { owner, name, field, method: wantMethod }) {
  const code = text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|`[^`]*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ')
  let depth = 0
  const topLevel = code.split('\n').map(line => {
    const current = depth
    depth += (line.match(/{/g) ?? []).length - (line.match(/}/g) ?? []).length
    return current === 0 ? line : ''
  }).join('\n')
  if (!owner) {
    if (new RegExp(`^\\s*(?:func|type|var|const)\\s+${name}\\b`, 'm').test(topLevel)) return true
    return [...topLevel.matchAll(/^\s*(?:var|const|type)\s*\(([^)]*)\)/gm)].some(m => new RegExp(`^\\s*${name}\\b`, 'm').test(m[1]))
  }
  const fields = new RegExp(`^\\s*type\\s+${owner}\\s+struct\\s*\\{([^}]*)\\}`, 'm').exec(code)?.[1]
  if (field) return !!fields && new RegExp(`(?:^|;)\\s*(?:\\w+\\s*,\\s*)*${name}\\b`, 'm').test(fields)
  if (wantMethod) return new RegExp(`^\\s*func\\s*\\(\\s*(?:\\w+\\s+)?\\*?${owner}\\s*\\)\\s*${name}\\s*\\(`, 'm').test(code)
  return false
}

async function addition(file, issue, changed, tree, base) {
  const read = (ref, path) => tree.run(['show', `${ref}:${path}`])
  let dir = posix.dirname(file.path)
  if (issue.path || issue.alias) {
    const specs = [...file.content.matchAll(/^\s*import\s+([^ (][^\n]*|\([^)]*\))/gm)]
    const imports = specs.flatMap(m => [...m[1].replace(/^\(/, '').matchAll(/^\s*(?:(\w+)\s+)?"([\w./-]+)"/gm)])
    const targets = imports.filter(([, alias, path]) => issue.path ? path === issue.path : (alias || posix.basename(path)) === issue.alias)
    if (targets.length !== 1 || issue.path && targets[0][1] === '_') return false
    const target = targets[0][2]
    const modules = []
    for (let root = dir; ; root = posix.dirname(root)) {
      modules.push(posix.join(root, 'go.mod'))
      if (root === '.') break
    }
    const existing = (await tree.run(['ls-tree', '--name-only', '-z', base, '--', ...modules])).split('\0')
    const mod = modules.find(path => existing.includes(path))
    if (!mod) return false
    const module = /^module\s+"?([^"\s]+)/m.exec(await read(base, mod))?.[1]
    if (!module || target !== module && !target.startsWith(module + '/') || target.split('/').includes('..')) return false
    dir = posix.join(posix.dirname(mod), target.slice(module.length))
  }
  const inPackage = path => posix.dirname(path) === dir && path.endsWith('.go') && !path.endsWith('_test.go') && !/^[._]/.test(posix.basename(path))
  const paths = [...changed].filter(([path, status]) => inPackage(path) && ['A', 'M'].includes(status)).map(([path]) => path)
  if (!paths.length) return false
  const glob = ':(glob)' + posix.join(dir, '*.go')
  if (issue.path) {
    const before = (await tree.run(['ls-tree', '-r', '--name-only', '-z', base, '--', dir])).split('\0')
    return !before.some(inPackage) && paths.some(path => changed.get(path) === 'A')
  }
  for (const path of paths) {
    if (!declares(await read(tree.merged, path), issue)) continue
    const hits = await tree.run(['grep', '-l', '-z', '-w', '-F', '-e', issue.name, base, '--', glob]).catch(error => {
      if (error.code === 1) return ''
      throw error
    })
    for (const hit of hits.split('\0').filter(Boolean)) {
      const old = hit.slice(base.length + 1)
      if (inPackage(old) && declares(await read(base, old), issue)) return false
    }
    return true
  }
  return false
}

export async function goMissingAddition({ diagnostic, source }, files, changed, tree, base) {
  if (source.state !== 'invalid' || source.name !== 'build' || source.message !== 'build failed') return false
  let found = false
  for (const line of diagnostic.split(/\r?\n/)) {
    if (!line.trim() || /^(?:# |FAIL(?:\s|$)|\s+go get |\s+[^\s]+ \(from \$GO(?:ROOT|PATH)\))/.test(line)) continue
    const error = /^(.+_test\.go):\d+(?::\d+)?:\s+(.+)$/.exec(line.trim())
    if (!error) return false
    const path = posix.normalize(error[1])
    const candidates = files.filter(f => f.path === path || f.path.endsWith('/' + path))
    const issue = missing(error[2])
    if (candidates.length !== 1 || !issue || !await addition(candidates[0], issue, changed, tree, base)) return false
    found = true
  }
  return found
}
