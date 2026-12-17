/** Parse JUnit XML into passed, failed assertion, and invalid-to-run results. */
export type TestResult = { name: string; state: 'passed' | 'failed' | 'invalid'; detail: string }
const attr = (tag: string, name: string) => new RegExp('\\b' + name + '=["\']([^"\']*)["\']').exec(tag)?.[1]?.replaceAll('&amp;', '&').replaceAll('&quot;', '"')

export function junitResults(xml: string): TestResult[] {
  if (!/<(?:testsuite|testsuites)\b/.test(xml)) throw new Error('JUnit file has no testsuite')
  const out: TestResult[] = []
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const tag = '<testcase ' + match[1] + '>' + (match[2] ?? '')
    const classname = attr(tag, 'classname') ?? ''
    const testName = attr(tag, 'name') ?? ''
    const name = classname && testName ? classname + '::' + testName : testName
    const error = /<(error|failure|skipped)\b([^>]*)>([\s\S]*?)<\/(?:error|failure|skipped)>|<(error|failure|skipped)\b([^>]*)\/>/.exec(tag)
    const type = error?.[1] ?? error?.[4]
    const attrs = error?.[2] ?? error?.[5] ?? ''
    const detail = (error?.[3] ?? '').replace(/<[^>]+>/g, '').trim() || /message=["']([^"']*)["']/.exec(attrs)?.[1] || ''
    const state = type === 'error' || type === 'skipped' ? 'invalid' : type === 'failure' ? 'failed' : 'passed'
    out.push({ name, state, detail })
  }
  if (!out.length) throw new Error('JUnit file has no testcase')
  return out
}

