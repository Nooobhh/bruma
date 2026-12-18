/** Parse JUnit XML into passed, failed assertion, and invalid-to-run results. */
export type TestResult = { name: string; state: 'passed' | 'failed' | 'invalid'; detail: string }

function decode(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, entity => {
    const entities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" }
    if (entity in entities) return entities[entity]!
    const codePoint = entity[2]?.toLowerCase() === 'x' ? Number.parseInt(entity.slice(3, -1), 16) : Number.parseInt(entity.slice(2, -1), 10)
    return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : entity
  })
}

function attributes(tag: string): Record<string, string> {
  const found: Record<string, string> = {}
  for (const match of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) found[match[1]!] = decode(match[2] ?? match[3] ?? '')
  return found
}

export function junitResults(xml: string): TestResult[] {
  if (!/<(?:[\w.-]+:)?(?:testsuite|testsuites)\b/.test(xml)) throw new Error('JUnit file has no testsuite')
  const out: TestResult[] = []
  const openingTags = /<(?:[\w.-]+:)?testcase\b((?:"[^"]*"|'[^']*'|[^>])*)>/g
  for (const match of xml.matchAll(openingTags)) {
    const attrs = attributes(match[1] ?? '')
    const start = (match.index ?? 0) + match[0].length
    const selfClosing = /\/$/.test((match[1] ?? '').trim())
    let body = ''
    if (!selfClosing) {
      const end = /<\/(?:[\w.-]+:)?testcase\s*>/g
      end.lastIndex = start
      const closing = end.exec(xml)
      if (!closing) throw new Error('JUnit testcase is not closed')
      body = xml.slice(start, closing.index)
    }
    const classname = attrs.classname ?? ''
    const testName = attrs.name ?? ''
    const name = classname && testName ? classname + '::' + testName : testName
    const result = /<(?:[\w.-]+:)?(error|failure|skipped)\b((?:"[^"]*"|'[^']*'|[^>])*)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?(?:error|failure|skipped)\s*>)/.exec(body)
    const type = result?.[1]
    const detailAttrs = attributes(result?.[2] ?? '')
    const detail = decode((result?.[3] ?? '').replace(/<[^>]+>/g, '').trim()) || detailAttrs.message || ''
    const state = type === 'error' || type === 'skipped' ? 'invalid' : type === 'failure' ? 'failed' : 'passed'
    out.push({ name, state, detail })
  }
  if (!out.length) throw new Error('JUnit file has no testcase')
  return out
}
