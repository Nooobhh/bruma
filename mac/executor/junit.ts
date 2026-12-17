/** Parse JUnit XML into passed, failed assertion, and invalid-to-run results. */
export type TestResult = { name: string; state: 'passed' | 'failed' | 'invalid'; detail: string }
const attr = (tag: string, name: string) => new RegExp('\\b' + name + '=["\']([^"\']*)["\']').exec(tag)?.[1]?.replaceAll('&amp;', '&').replaceAll('&quot;', '"')

export function junitResults(xml: string): TestResult[] {
  if (!/<(?:testsuite|testsuites)\b/.test(xml)) throw new Error('JUnit file has no testsuite')
  const out: TestResult[] = []
  for (const match of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const tag = '<testcase ' + match[1] + '>' + (match[2] ?? '')
    const name = [attr(tag, 'classname'), attr(tag, 'name')].filter(Boolean).join('::')
    const error = /<(error|failure|skipped)\b[^>]*\/?>(?:([\s\S]*?)<\/(?:error|failure|skipped)>)?/.exec(tag)
    const state = error?.[1] === 'error' || error?.[1] === 'skipped' ? 'invalid' : error?.[1] === 'failure' ? 'failed' : 'passed'
    out.push({ name, state, detail: error?.[2]?.replace(/<[^>]+>/g, '').trim() ?? '' })
  }
  if (!out.length) throw new Error('JUnit file has no testcase')
  return out
}

