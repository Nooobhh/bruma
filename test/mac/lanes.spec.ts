/** 改动判断：一次改动走免检、直通还是完整流程。先看碰了哪里，再看改了多少。 */
import { describe, expect, it } from 'vitest'
import { laneFromStatus, laneOf, matches, parseLanes, parseNumstat, LanesError } from '../../mac/executor/lanes.ts'
import { ProjectError, parseProjectFile } from '../../mac/executor/project.ts'

const change = (path: string, added = 1, deleted = 0) => ({ path, added, deleted })
const rules = parseLanes({ critical: ['src/billing/**', 'scripts/publish.sh', 'src/guard.mjs'], docs: ['docs/**'] })

describe('走哪条路', () => {
  it('只动了文档：免检；两份 README、只留本机的 CLAUDE.md 和 ROADMAP（迁移时删它们）、CHANGELOG 和项目声明的文档路径都算', () => {
    expect(laneOf(rules, [change('README.md'), change('README.zh-CN.md'), change('CHANGELOG.md'), change('docs/hub.md', 200)])).toMatchObject({ lane: 'docs' })
    expect(laneOf(rules, [change('CLAUDE.md', 300), change('ROADMAP.md', 200)])).toMatchObject({ lane: 'docs' })
  })
  it('不用声明也算文档的：任何一层的 README、docs/ 下的 Markdown；docs/ 下别的文件、别处的 .md（技能、运行时读的提示词）照代码算', () => {
    const plain = parseLanes(undefined)
    expect(laneOf(plain, [change('docs/hub.md', 200), change('docs/legal/terms.md'), change('web/README.md'), change('duo/README.zh-CN.md')]).lane).toBe('docs')
    for (const path of ['docs/topics.schema.json', 'docs/acceptance/overlay.json', 'skills/boxci/SKILL.md', 'packages/core/assets/prompts/i2v.md', 'DESIGN.md']) {
      expect(laneOf(plain, [change(path)]).lane, path).toBe('direct')
    }
  })
  it('碰了关键路径：完整流程，改一行也是；改项目配置和审查要点一定是', () => {
    expect(laneOf(rules, [change('src/billing/cost.go', 1)])).toMatchObject({ lane: 'full', reason: '碰了关键路径：src/billing/cost.go' })
    expect(laneOf(rules, [change('README.md'), change('scripts/publish.sh', 1)]).lane).toBe('full')
    expect(laneOf(parseLanes(undefined), [change('.bruma/project.yml', 1)]).lane).toBe('full')
    expect(laneOf(parseLanes(undefined), [change('.bruma/review.md', 1)]).lane).toBe('full')
  })
  it('其余代码：不超过 30 行、3 个文件走直通，超了走完整流程；文档和测试不计入', () => {
    expect(laneOf(rules, [change('src/a.ts', 20, 10), change('src/b.ts', 0, 0), change('test/a.spec.ts', 300), change('CHANGELOG.md', 5)]))
      .toEqual({ lane: 'direct', reason: '小改动：2 个文件 30 行，没碰关键路径', files: 2, lines: 30 })
    expect(laneOf(rules, [change('src/a.ts', 20, 11)])).toMatchObject({ lane: 'full', files: 1, lines: 31 })
    expect(laneOf(rules, [change('a.ts'), change('b.ts'), change('c.ts'), change('d.ts')])).toMatchObject({ lane: 'full', reason: '改动不小：4 个文件 4 行（门槛 3 个文件 30 行，不算文档和测试）' })
    expect(laneOf(rules, [change('test/a.spec.ts', 500), change('src/x_test.go', 80)])).toMatchObject({ lane: 'direct', reason: '只改了测试和文档' })
  })
  it('项目自己定门槛；lines 写 0 就是不允许直通；二进制文件算不出行数走完整流程；没有改动不放行', () => {
    expect(laneOf(parseLanes({ small: { lines: 100, files: 10 } }), [change('src/a.ts', 80)]).lane).toBe('direct')
    expect(laneOf(parseLanes({ small: { lines: 0 } }), [change('src/a.ts', 1)])).toMatchObject({ lane: 'full', reason: '这个项目不允许直通' })
    expect(laneOf(parseLanes({ small: { lines: 0 } }), [change('README.md')]).lane, '文档照旧免检').toBe('docs')
    expect(laneOf(rules, [{ path: 'assets/logo.png', added: 0, deleted: 0, binary: true }])).toMatchObject({ lane: 'full' })
    expect(laneOf(rules, []).lane).toBe('full')
  })
})

describe('路径写法', () => {
  it('带 / 的从仓库根对起，不带的对文件名；* 不跨目录，** 跨；写目录就是它下面的全部', () => {
    expect(matches('src/billing/**', 'src/billing/a/b.go')).toBe(true)
    expect(matches('src/billing/**', 'lib/src/billing/a.go')).toBe(false)
    expect(matches('src/*.ts', 'src/a.ts')).toBe(true)
    expect(matches('src/*.ts', 'src/x/a.ts')).toBe(false)
    expect(matches('src/core', 'src/core/engine.ts')).toBe(true)
    expect(matches('src/core/', 'src/core.ts')).toBe(false)
    expect(matches('*_test.go', 'backend/internal/service/x_test.go')).toBe(true)
    expect(matches('Dockerfile', 'deploy/Dockerfile')).toBe(true)
    expect(matches('**/__tests__/**', 'web/src/__tests__/a.ts')).toBe(true)
    expect(matches('a.b', 'aXb')).toBe(false)
    // 文件名里带换行的也对得上（** 、目录前缀、目录下的全部、不带 / 的文件名写法都是）。
    expect(matches('src/pay/**', 'src/pay/cost\ncalc.ts')).toBe(true)
    expect(matches('src/pay', 'src/pay/a\nb/c.ts')).toBe(true)
    expect(matches('**/__tests__/**', 'we\nb/__tests__/a\n.ts')).toBe(true)
    expect(matches('*.spec.*', 'di\nr/a.spec.ts')).toBe(true)
    expect(matches('.bruma/**', '.bruma/x\ny.yml')).toBe(true)
    expect(matches('src/*.ts', 'src/a\nb.ts')).toBe(true)
    expect(laneOf(rules, parseNumstat('1\t0\tsrc/billing/cost\ncalc.go\0')).lane).toBe('full')
    expect(laneOf(parseLanes(undefined), parseNumstat('1\t0\t.bruma/pro\nject.yml\0')).lane).toBe('full')
  })
})

describe('读规则和改动', () => {
  it('确认路径沿用关键路径语法，文档和小改动也必须走完整流程', () => {
    expect(parseLanes(undefined).confirm).toEqual([])
    expect(parseLanes({}).confirm).toEqual([])
    const lanes = parseLanes({ confirm: ' db/** ' })
    expect(lanes.confirm).toEqual(['db/**'])
    for (const path of ['db/a.sql', 'db/README.md']) expect(laneOf(lanes, [change(path)]).lane).toBe('full')
    for (const confirm of [' ', [1], null]) expect(() => parseLanes({ confirm })).toThrow('lanes.confirm')
    expect(() => parseLanes({ unknown: true })).toThrow(/critical、confirm/)
  })
  it('lanes 写错了说清楚错在哪', () => {
    expect(() => parseLanes({ criticl: ['x'] })).toThrow(LanesError)
    expect(() => parseLanes({ small: { lines: -1 } })).toThrow('lanes.small.lines')
    expect(() => parseLanes({ critical: [1] })).toThrow('lanes.critical')
    expect(() => parseProjectFile('description: x\nlanes: { small: 3 }\n')).toThrow(ProjectError)
  })
  it('project.yml 里的 local 要是 stages 里有的阶段', () => {
    const file = parseProjectFile('description: x\nstages: { test: [npm test], build: [make] }\nlocal: [test]\nlanes: { critical: [src/pay] }\n')
    expect(file.delivery).toBeUndefined()
    expect(parseProjectFile('description: x\ndelivery: {}\n').delivery).toBeUndefined()
    expect(parseProjectFile('description: x\ndelivery: { merge: squash }\n').delivery).toEqual({ merge: 'squash' })
    expect(file.local).toEqual(['test'])
    expect(file.lanes.critical).toEqual(['src/pay'])
    expect(file.lanes.small).toEqual({ lines: 30, files: 3 })
    expect(() => parseProjectFile('description: x\nstages: { test: [npm test] }\nlocal: [lint]\n')).toThrow('local')
  })
  it('git diff --numstat -z：路径原样（中文、带空白和制表符的都不转义），二进制标出来', () => {
    expect(parseNumstat('3\t1\tsrc/a.ts\0-\t-\tlogo.png\x000\t9\tdocs/a b.md\x001\t0\tsrc/pay/费用.ts\x002\t2\tsrc/we\tird.ts\0')).toEqual([
      { path: 'src/a.ts', added: 3, deleted: 1 }, { path: 'logo.png', added: 0, deleted: 0, binary: true }, { path: 'docs/a b.md', added: 0, deleted: 9 },
      { path: 'src/pay/费用.ts', added: 1, deleted: 0 }, { path: 'src/we\tird.ts', added: 2, deleted: 2 }])
    expect(laneOf(rules, parseNumstat('1\t0\tsrc/billing/费用.go\0')).lane, '中文路径照样对得上关键路径').toBe('full')
  })
  it('重命名在 git 里是删旧的、加新的两条：从关键路径里挪出去、挪进来都算碰了关键路径；别处改名按删加的行数算', () => {
    expect(laneOf(rules, parseNumstat('0\t5\tsrc/billing/cost.go\x005\t0\tsrc/cost.go\0'))).toMatchObject({ lane: 'full', reason: '碰了关键路径：src/billing/cost.go' })
    expect(laneOf(rules, parseNumstat('0\t5\tsrc/x.go\x005\t0\tsrc/billing/x.go\0')).lane).toBe('full')
    expect(laneOf(rules, parseNumstat('0\t2\tsrc/a.ts\x002\t0\tsrc/b.ts\0'))).toMatchObject({ lane: 'direct', files: 2, lines: 4 })
    expect(laneOf(rules, parseNumstat('0\t0\tscripts/run.sh\0')).lane, '只改了可执行位：0 行，小改动').toBe('direct')
    expect(laneOf(rules, parseNumstat('-\t-\tassets/logo.png\0')).lane).toBe('full')
  })
  it('ship 记在提交上的那句话说的是哪条路', () => {
    expect(laneFromStatus('直通：小改动：1 个文件 4 行，没碰关键路径')).toBe('direct')
    expect(laneFromStatus('免检：只改了文档：README.md')).toBe('docs')
    expect(laneFromStatus('完整流程：碰了关键路径')).toBe('full')
    expect(laneFromStatus('随便写的')).toBeUndefined()
    expect(laneFromStatus(undefined)).toBeUndefined()
  })
})
