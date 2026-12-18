/** 交付：假的 GitHub、假的 codex、假的 shell，看一个 PR 怎么走完审查、检查、合并、发布、核对，以及每一步不过时怎样。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Delivery, DeliveryError, bypasses, codeDiff, deliveryFrom, findDelivery, fixing, parseDeliveryConfig, parseFindings, reviewPrompt, type Shell } from '../../mac/executor/delivery.ts'
import { fakeCodex, fakeGitHub, noisyBoxciRun } from './fake-github.ts'
import { OUTPUT_CHARS } from '../../mac/executor/mac.ts'
import type { Critic } from '../../mac/executor/critic.ts'
import type { CodexJob } from '../../mac/executor/codex.ts'

function setup() {
  const github = fakeGitHub()
  const codex = fakeCodex()
  const git: string[][] = []
  const shells: { command: string; cwd: string; env?: Record<string, string> | undefined }[] = []
  const progress: string[] = []
  /** 执行方日志。 */
  const logs: string[] = []
  /** 各条 shell 命令怎么回；health 默认回线上现在的版本。 */
  /** `publishLog`：发布命令的完整输出（像真的 shell 那样写进 logFile）；不给就和屏幕输出一样。 */
  const answers = { check: { code: 0, output: '全部通过' } as Shell, publish: { code: 0, output: '已部署' } as Shell, publishLog: undefined as string | undefined, live: 'base0',
    /** 项目自己改版本号文件的命令（./scripts/set-version.sh）怎么回。 */
    version: { code: 0, output: '' } as Shell,
    /** 本机 git 算出来的这个 PR 的改动（`git diff --numstat -z` 的输出）；不给就是算不出改动，照常审查。 */
    numstat: '',
    judge: (input: any) => JSON.stringify({ files: [{ path: 'tests/eval/test_pr7_ping.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_ping.spec.ts', name: 'ping', kind: 'acceptance', scenario: input.goal, expect: '200' }], gaps: [] }),
    junit: '<testsuite><testcase classname="tests.eval" name="ping"/></testsuite>',
    /** 别的 git 命令怎么回（切版本时用）；不给或返回 undefined 就回空。 */
    git: undefined as ((args: string[]) => string | undefined) | undefined, evalRun: false }
  let evaluationRuns = 0
  const shell = async (command: string, options: { cwd: string; env?: Record<string, string>; logFile?: string }): Promise<Shell> => {
    shells.push({ command, cwd: options.cwd, env: options.env })
    if (command.startsWith('boxci')) {
      if (/boxci run eval(?:\s|$)/.test(command)) {
        evaluationRuns++
        mkdirSync(options.cwd, { recursive: true })
        const artifact = join(options.cwd, 'eval.xml')
        const repairedJUnit = answers.junit.includes('import failed') && evaluationRuns > 2 ? '<testsuite><testcase classname="tests.eval" name="ping"/></testsuite>' : answers.junit
        writeFileSync(artifact, answers.junit.includes('unexpected allow') && evaluationRuns === 1 ? '<testsuite><testcase classname="test_pr7_login" name="login"/></testsuite>' : repairedJUnit)
        return { code: 0, output: '产物 ' + artifact }
      }
      return answers.check
    }
    if (command.startsWith('./scripts/set-version')) return answers.version
    if (command.startsWith('./scripts/deploy.sh')) {
      if (options.logFile) writeFileSync(options.logFile, answers.publishLog ?? answers.publish.output)
      // 3：自动能发的都发了、还有一步要人做，线上也是这次的。
      if (answers.publish.code === 0 || answers.publish.code === 3) answers.live = options.env!.BRUMA_COMMIT!
      return answers.publish
    }
    return { code: 0, output: `Warning: 一行杂音\n{"version":"${answers.live}"}` }
  }
  const workRoot = mkdtempSync(join(tmpdir(), 'bruma-delivery-'))
  const delivery = (effort = 'xhigh', extra: { critic?: Critic; goal?: string; judge?: (input: any) => Promise<string>; eval?: boolean; confirmPaths?: string[]; approvals?: any[]; requestApproval?: (request: any, detail: string) => Promise<void> } = {}) => new Delivery({
    gh: github.gh, git: async args => { git.push(args); const command = args.slice(2).join(' '); if (command.startsWith('show FETCH_HEAD:.bruma-evaluation.json')) return github.state.refs.get('refs/bruma/eval/7') ?? ''; if (command.includes('push') && command.includes('refs/bruma/eval/')) { github.state.refs.set('refs/bruma/eval/7', JSON.stringify({ head: 'head1', base: 'main', evaluation: answers.judge({ goal: 'goal' }) })); return '' } if (command.includes('rev-parse HEAD^') || command.includes('FETCH_HEAD^')) return 'head1'; if (command.includes('rev-parse') && command.includes('refs/bruma/pr/')) return github.state.pr.head.sha; if (command.startsWith('merge-base')) return ''; if (command.includes('commit-tree')) return 'merge-tree'; if (command.includes('update-ref')) return ''; return args.includes('--numstat') ? answers.numstat : answers.git?.(args) ?? '' }, shell, codex: codex.codex, pause: async () => {},
    progress: async text => { progress.push(text) }, log: text => { logs.push(text) }, ...(extra.critic ? { critic: extra.critic } : {}), ...(extra.judge ? { judge: extra.judge } : {}),
    ...(extra.eval ? { judge: extra.judge ?? (async input => answers.judge(input)) } : {}), evaluationBox: 'worker', ...(extra.confirmPaths ? { confirmPaths: extra.confirmPaths } : {}), approvals: async () => extra.approvals ?? [], requestApproval: extra.requestApproval,
  }, { repo: 'owner/app', number: 7, local: '/repos/app', workRoot, reviewer: { effort }, ...(extra.goal ? { goal: extra.goal } : {}) })
  return { github, codex, git, shells, progress, logs, answers, workRoot, delivery }
}

describe('交付', () => {
  it('一路通过：boxci 检查 → 只读审查 → 按审过的提交合并 → 在合并后的代码里发布 → 线上版本对上', async () => {
    const { github, codex, git, shells, progress, workRoot, delivery } = setup()
    const result = await delivery().run()

    expect(result).toEqual({ kind: 'live', merge: 'merge-of-head1', version: 'merge-of-head1' })
    const review = codex.jobs[0]!
    expect(review).toMatchObject({ review: { effort: 'xhigh' } })
    expect(review.prompt).toContain('别把密钥写进代码')
    expect(review.prompt, '只报现实中会碰到的').toContain('要靠仓库作者自己故意构造才能触发的')
    expect(review.prompt, '不替作者设计修法').toContain('不要建议加防护层、兜底分支、额外校验')
    expect(review.prompt).toContain('加了 /ping')
    expect(github.state.statuses.get('head1')!.map(item => `${item.context}:${item.state}`)).toEqual(['bruma/review:success', 'bruma/check:success'])
    const checkout = join(workRoot, 'deliver', 'app')
    expect(git).toContainEqual(['-C', '/repos/app', 'fetch', 'origin', 'refs/pull/7/head'])
    expect(git).toContainEqual(['-C', '/repos/app', 'worktree', 'add', '--detach', checkout, 'head1'])
    expect(shells[0]).toMatchObject({ command: 'boxci run test', cwd: checkout })
    expect(github.calls).toContainEqual(['pr', 'merge', '7', '--repo', 'owner/app', '--squash', '--match-head-commit', 'head1'])
    expect(shells.find(item => item.command.startsWith('./scripts'))).toMatchObject({ cwd: checkout, env: { BRUMA_COMMIT: 'merge-of-head1' } })
    expect(progress).toEqual(['交付中：检查', '交付中：审查第 1 轮', '交付中：合并', '交付中：发布', '交付中：核对线上版本'])
  })

  it('小改动的 PR（没碰关键路径、不超过门槛）不审查：检查照跑，记一笔“不审查”，合并发布；贴了“完整流程”标签或碰了关键路径的照常审', async () => {
    const small = setup()
    small.answers.numstat = '3\t1\tapp.js\x0080\t0\ttest/app.spec.js\0'
    expect(await small.delivery().run()).toMatchObject({ kind: 'live', merge: 'merge-of-head1' })
    expect(small.codex.jobs, '没起审查').toEqual([])
    expect(small.shells[0]).toMatchObject({ command: 'boxci run test' })
    expect(small.progress).toEqual(['交付中：检查', '交付中：合并', '交付中：发布', '交付中：核对线上版本'])
    expect(small.github.state.statuses.get('head1')!.find(item => item.context === 'bruma/review')).toMatchObject({ state: 'success', description: '小改动：1 个文件 4 行，没碰关键路径，不审查' })
    // 改动是在本机的检出里用 git 算的：三个点，只算这个 PR 自己的改动。
    expect(small.git).toContainEqual(['-C', '/repos/app', 'diff', '--numstat', '--no-renames', '-z', 'origin/main...head1'])

    const labelled = setup()
    labelled.answers.numstat = '3\t1\tapp.js\0'
    labelled.github.state.pr.labels = [{ name: '完整流程' }]
    await labelled.delivery().run()
    expect(labelled.codex.jobs).toHaveLength(1)

    const rules = (t: ReturnType<typeof setup>) => {
      t.github.state.files.delete('.bruma/delivery.yml')
      t.github.state.files.set('.bruma/project.yml', 'description: 练手\nstages: { test: [npm test] }\nlanes: { critical: [src/pay/**] }\ndelivery: { check: test }\n')
    }
    const critical = setup(); rules(critical)
    critical.answers.numstat = '1\t0\tsrc/pay/cost.js\0'
    await critical.delivery().run()
    expect(critical.codex.jobs).toHaveLength(1)
    // 把文件从关键路径里挪出去：git 里是删旧的、加新的，旧路径在，照样要审。
    const moved = setup(); rules(moved)
    moved.answers.numstat = '0\t5\tsrc/pay/cost.js\x005\t0\tsrc/cost.js\0'
    await moved.delivery().run()
    expect(moved.codex.jobs).toHaveLength(1)
    // 算不出改动（没有输出）：照常审查。
    const unknown = setup()
    await unknown.delivery().run()
    expect(unknown.codex.jobs).toHaveLength(1)
  })

  it('读改动判断的规则时出错（网络、GitHub 接口）：不退回默认规则把该审的放过去，这一趟算出错、下次再来', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', 'description: 练手\nstages: { test: [npm test] }\nlanes: { critical: [app.js] }\ndelivery: { check: test }\n')
    // 交付配置读得到；随后读规则的那一次 GitHub 出错。
    let reads = 0
    const gh = t.github.gh
    const flaky = async (args: string[]) => {
      if (args.some(arg => arg.includes('contents/.bruma/project.yml')) && ++reads === 2) throw new Error('gh: HTTP 502')
      return gh(args)
    }
    const delivery = new Delivery({ gh: flaky, git: async args => args.includes('--numstat') ? '1\t0\tapp.js\0' : '', shell: async () => ({ code: 0, output: '' }), codex: t.codex.codex, pause: async () => {}, progress: async () => {}, log: () => {} },
      { repo: 'owner/app', number: 7, local: '/repos/app', workRoot: t.workRoot, reviewer: { effort: 'xhigh' } })
    await expect(delivery.run()).rejects.toThrow('HTTP 502')
    expect(t.github.state.pr.merged, '没合并').toBe(false)
    expect(t.github.state.statuses.get('head1')?.some(item => item.context === 'bruma/review'), '没记成“不审查”').toBeFalsy()
    // 下一趟读得到了：碰了关键路径，照常审查。
    await delivery.run()
    expect(t.codex.jobs).toHaveLength(1)
  })

  it('直通合入的提交（bruma ship）：认 ship 记在上面的状态，配了检查的还要有检查通过，再发布并核对线上版本；没有记录的、不上线的项目都不发', async () => {
    const lane = (description: string) => ({ context: 'bruma/lane', state: 'success', description })
    const check = { context: 'bruma/check', state: 'success', description: '' }
    const t = setup()
    t.github.state.pushed.push({ sha: 'ship111', message: 'fix: 小改动', author: 'me' })
    t.github.state.main.push('ship111')
    expect(await t.delivery().publishDirect('ship111', 'main'), '没有 ship 的记录').toBe('unverified')
    t.github.state.statuses.set('ship111', [lane('直通：小改动：1 个文件 4 行，没碰关键路径')])
    expect(await t.delivery().publishDirect('ship111', 'main'), '配了检查却没有检查通过的记录').toBe('unverified')
    expect(t.shells).toEqual([])
    t.github.state.statuses.set('ship111', [lane('直通：小改动：1 个文件 4 行，没碰关键路径'), check])
    expect(await t.delivery().publishDirect('ship111', 'main')).toEqual({ kind: 'live', merge: 'ship111', version: 'ship111' })
    expect(t.shells.find(item => item.command.startsWith('./scripts'))).toMatchObject({ env: { BRUMA_COMMIT: 'ship111' } })
    expect(t.github.state.statuses.get('ship111')![0]).toMatchObject({ context: 'bruma/publish', state: 'success' })

    // 只改文档的不用发布：ship 免检合入的，和手推的文档（以前放行的 CLAUDE.md、ROADMAP 直推也算）。
    const docs = setup()
    docs.github.state.pushed.push({ sha: 'doc2222', message: 'docs', author: 'me', files: ['docs/hub.md'] }, { sha: 'doc3333', message: 'docs', author: 'me', files: ['README.md'] },
      { sha: 'raw4444', message: 'fix', author: 'me', files: ['app.js'] })
    docs.github.state.statuses.set('doc2222', [lane('免检：只改了文档：docs/hub.md')])
    expect(await docs.delivery().publishDirect('doc2222', 'main')).toBe('docs')
    expect(await docs.delivery().publishDirect('doc3333', 'main')).toBe('docs')
    docs.github.state.pushed.push({ sha: 'doc8888', message: 'docs', author: 'me', files: ['CLAUDE.md', 'ROADMAP.md'] })
    expect(await docs.delivery().publishDirect('doc8888', 'main')).toBe('docs')
    expect(await docs.delivery().publishDirect('raw4444', 'main')).toBe('unverified')
    // 交付自己切版本推上来的提交也不用发布（发布合并的那个提交时已经带着它上线了）；标题一样却带了代码的不认。
    docs.github.state.pushed.push({ sha: 'rel5555', message: 'chore: 发布 0.3.6', author: 'me', files: ['CHANGELOG.md', 'package.json', 'package-lock.json'] },
      { sha: 'fake666', message: 'chore: 发布 0.3.7', author: 'me', files: ['CHANGELOG.md', 'app.js'] })
    expect(await docs.delivery().publishDirect('rel5555', 'main')).toBe('docs')
    expect(await docs.delivery().publishDirect('fake666', 'main')).toBe('unverified')
    // 项目写了 delivery.version 的，版本提交动了别的版本号文件也认。
    docs.github.state.pushed.push({ sha: 'rel7777', message: 'chore: 发布 2.8.1', author: 'me', files: ['CHANGELOG.md', 'Cargo.toml', 'Cargo.lock'] })
    expect(await docs.delivery().publishDirect('rel7777', 'main')).toBe('unverified')
    docs.github.state.files.set('.bruma/delivery.yml', `${docs.github.state.files.get('.bruma/delivery.yml')}version: ./scripts/set-version.sh\n`)
    expect(await docs.delivery().publishDirect('rel7777', 'main')).toBe('docs')
    expect(docs.shells).toEqual([])

    const offline = setup()
    offline.github.state.files.set('.bruma/delivery.yml', 'check: test\n')
    offline.github.state.statuses.set('ship555', [lane('直通：小改动'), check])
    expect(await offline.delivery().publishDirect('ship555', 'main'), '不上线的项目没有发布').toBe('offline')
    expect(await offline.delivery().publishes('main')).toBe(false)
  })

  it('合并后删掉 PR 的分支', async () => {
    const own = setup()
    await own.delivery().run()
    expect(own.github.state.deleted).toEqual(['feature/ping'])
  })

  it('交付只处理头分支在本仓库里的 PR：从别人的分叉开的（分叉删了的也算）不检查、不审查、不合并、不发布，GitHub 上什么都不动', async () => {
    for (const repo of [{ full_name: 'someone/app' }, null]) {
      const fork = setup()
      fork.github.state.pr.head.repo = repo
      expect(await fork.delivery().run()).toEqual({ kind: 'foreign' })
      expect(fork.shells, '没跑检查、发布').toEqual([])
      expect(fork.codex.jobs, '没审查').toEqual([])
      expect(fork.git, '没取它的代码').toEqual([])
      expect(fork.progress).toEqual([])
      expect(fork.github.state.pr).toMatchObject({ merged: false, draft: false, labels: [] })
      expect(fork.github.state.statuses.size).toBe(0)
      expect(fork.github.state.comments).toEqual([])
      expect(fork.github.calls.filter(args => args[0] !== 'api' || args.includes('-X')), '只读了 PR').toEqual([])
    }
    // 已经合并了的（你在 GitHub 上手动合的）也不归交付发布。
    const merged = setup()
    Object.assign(merged.github.state.pr, { state: 'closed', merged: true, merge_commit_sha: 'merge-of-head1', head: { ...merged.github.state.pr.head, repo: { full_name: 'someone/app' } } })
    expect(await merged.delivery().run()).toEqual({ kind: 'foreign' })
    expect(merged.shells).toEqual([])
    // 仓库名大小写不同也是本仓库。
    const own = setup()
    own.github.state.pr.head.repo = { full_name: 'Owner/App' }
    expect(await own.delivery().run()).toMatchObject({ kind: 'live' })
  })

  it('审查的 Codex 卡住（模型接口限流时它一声不吭地等）：连续 10 分钟没输出就结束；说明里写清卡在哪、带会话编号，不标审查失败', async () => {
    const t = setup()
    const jobs: CodexJob[] = []
    t.codex.codex = job => { jobs.push(job); return { session: Promise.resolve('t-9'), stop: () => {},
      done: Promise.resolve({ code: null, last: '', tail: 'codex 提示：Model metadata for gpt-x not found', stalled: true }) } }
    await expect(t.delivery().run()).rejects.toThrow('审查的 Codex 没跑完（10 分钟没有任何输出，多半卡在模型接口上（限流、断线），会话 t-9）：codex 提示：Model metadata for gpt-x not found')
    expect(jobs[0]).toMatchObject({ quietMs: 600_000 })
    expect(jobs[0]).not.toHaveProperty('model')
    expect(t.github.state.statuses.get('head1')?.some(item => item.context === 'bruma/review')).toBeFalsy()
  })

  it('审查有问题：意见记在 PR 上、提交标失败，退回；下一轮带上前几轮的意见；三轮都不过就不再审，交给人', async () => {
    const { github, codex, delivery } = setup()
    const finding = '{"findings":[{"title":"app.js:3 密钥写死","text":"任何人看到代码就拿到密钥"}]}'
    codex.reviews.push(finding)
    const first = await delivery().run()
    expect(first).toMatchObject({ kind: 'returned', stage: 'review' })
    expect(first.kind === 'returned' && first.detail).toContain('app.js:3 密钥写死')
    expect(github.state.comments[0]).toMatch(/^<!-- bruma:review -->\n审查第 1 轮没通过/)
    expect(github.state.statuses.get('head1')![0]).toMatchObject({ context: 'bruma/review', state: 'failure' })
    expect(github.calls.some(call => call[1] === 'merge')).toBe(false)

    // 作者推了新提交，第二、三轮还是不过。
    for (const head of ['head2', 'head3']) {
      github.state.pr.head.sha = head
      codex.reviews.push(finding)
      expect((await delivery().run()).kind).toBe('returned')
    }
    expect(codex.jobs[2]!.prompt).toContain('审查第 2 轮没通过')
    github.state.pr.head.sha = 'head4'
    expect(await delivery().run()).toMatchObject({ kind: 'stuck' })
    expect(codex.jobs).toHaveLength(3)
  })

  it('三轮都不过之后：头提交上认得出交给人了（等放行、不是等修）；你放行了，审查算通过，交付照常合并、不再审', async () => {
    const { github, codex, delivery } = setup()
    const finding = '{"findings":[{"title":"app.js:3 密钥写死","text":"任何人看到代码就拿到密钥"}]}'
    for (const head of ['head1', 'head2', 'head3']) {
      github.state.pr.head.sha = head
      codex.reviews.push(finding)
      expect((await delivery().run()).kind).toBe('returned')
    }
    // 打回等修的不算交给人。
    expect(await delivery().failedAt('head3')).toMatchObject({ stuck: false })
    github.state.pr.head.sha = 'head4'
    expect(await delivery().run()).toEqual({ kind: 'stuck', detail: '审查已经 3 轮没通过', head: 'head4' })
    expect(await delivery().failedAt('head4')).toMatchObject({ stuck: true })
    await delivery().approve('head4')
    expect(await delivery().failedAt('head4')).toBeUndefined()
    expect(await delivery().run()).toMatchObject({ kind: 'live', merge: 'merge-of-head4' })
    expect(codex.jobs).toHaveLength(3)
    expect(github.state.statuses.get('head4')!.find(item => item.context === 'bruma/review')).toMatchObject({ state: 'success', description: '已在飞书放行' })
  })

  it('前几轮的意见又回来了（审查标了 repeat）：照常打回，说明里要求先写测试锁住这条规则、改不动就停下问用户；新问题不加这段', async () => {
    const { codex, delivery, github } = setup()
    codex.reviews.push('{"findings":[{"title":"app.js:3 密钥写死","text":"任何人看到代码就拿到密钥"}]}')
    const first = await delivery().run()
    expect(first.kind === 'returned' && first.detail).not.toContain('又回来了')
    github.state.pr.head.sha = 'head2'
    codex.reviews.push('{"findings":[{"title":"app.js:9 新问题","text":"x"},{"title":"app.js:5 第 1 轮第 1 条没修全","text":"换个地方还在","repeat":"1-1"}]}')
    const second = await delivery().run()
    expect(second).toMatchObject({ kind: 'returned', stage: 'review' })
    const detail = second.kind === 'returned' ? second.detail : ''
    expect(detail).toContain('第 2 条是前几轮的意见又回来了')
    expect(detail).toContain('先写一个按它说的规则断言的测试')
    expect(detail).toContain('问用户')
    expect(github.state.comments.at(-1), 'PR 上的意见也带着这段').toContain('又回来了')
    // 审查提示里说清 repeat 怎么写。
    expect(codex.jobs[1]!.prompt).toContain('"repeat":"1-3"')
    expect(reviewPrompt(undefined, '目标', [])).toContain('新问题不写这个字段')
  })

  it('审查意见贴上了、失败状态却没写成（GitHub 出错）：下一回不再审同一个提交、不多算一轮，补上状态接着退回', async () => {
    const { github, codex, delivery } = setup()
    const finding = '{"findings":[{"title":"app.js:3 密钥写死","text":"任何人看到代码就拿到密钥"}]}'
    codex.reviews.push(finding)
    const gh = github.gh
    let broken = true
    github.gh = async args => {
      if (broken && args[1] === 'repos/owner/app/statuses/head1' && args.includes('state=failure')) { broken = false; throw new Error('gh: Server Error (HTTP 502)') }
      return await gh(args)
    }
    await expect(delivery().run()).rejects.toThrow('HTTP 502')
    expect(github.state.comments).toHaveLength(1)

    const again = await delivery().run()
    expect(again).toMatchObject({ kind: 'returned', stage: 'review' })
    expect(again.kind === 'returned' && again.detail).toContain('app.js:3 密钥写死')
    expect(again.kind === 'returned' && again.detail).not.toContain('bruma:head')
    expect(codex.jobs, '同一个提交不再审').toHaveLength(1)
    expect(github.state.comments, '不多算一轮').toHaveLength(1)
    expect(github.state.statuses.get('head1')![0]).toMatchObject({ context: 'bruma/review', state: 'failure' })

    // 作者推了新提交：接着算第 2 轮，前一轮的意见照常带给审查。
    github.state.pr.head.sha = 'head2'
    codex.reviews.push(finding)
    await delivery().run()
    expect(codex.jobs[1]!.prompt).toContain('审查第 1 轮没通过')
    expect(codex.jobs[1]!.prompt).not.toContain('bruma:head')
    expect(github.state.comments[1]).toMatch(/^<!-- bruma:review -->\n审查第 2 轮没通过/)
  })

  it('检查不过：退回，带上输出的最后几行；机器暂时不可用（75）不算不过，交给人', async () => {
    const { github, answers, delivery } = setup()
    answers.check = { code: 1, output: 'ok 1\nnot ok 2 - /ping 返回 500\n' }
    const failed = await delivery().run()
    expect(failed).toMatchObject({ kind: 'returned', stage: 'check' })
    expect(failed.kind === 'returned' && failed.detail).toContain('not ok 2')
    expect(github.state.statuses.get('head1')![0]).toMatchObject({ context: 'bruma/check', state: 'failure' })

    github.state.pr.head.sha = 'head2'
    answers.check = { code: 75, output: '机器冷却中' }
    expect(await delivery().run()).toMatchObject({ kind: 'unavailable', detail: '机器冷却中' })
  })

  it('检查不过、屏幕上只剩日志噪声：从 boxci 记下的完整日志里找出没过的测试，附上日志位置；完整日志读不到就用屏幕输出', async () => {
    const { answers, delivery, workRoot } = setup()
    const logFile = join(workRoot, 'run.log')
    const { log, screen } = noisyBoxciRun(logFile)
    writeFileSync(logFile, log)
    answers.check = { code: 1, output: screen }
    const failed = await delivery().run()
    const detail = failed.kind === 'returned' ? failed.detail : ''
    expect(detail).toContain('检查没通过（boxci run test）')
    expect(detail).toContain('--- FAIL: TestOrderTotalsRoundDown')
    expect(detail).toContain('"31" is not less than "16"')
    expect(detail).toContain(`完整日志：\`${logFile}\``)
    expect(detail).not.toContain('CacheWarm')
    expect(detail.length).toBeLessThan(2000)

    // 日志文件不在了：屏幕输出里只有噪声和 boxci 的结果，如实说没认出来，退出原因和日志位置照给。
    const gone = setup()
    gone.answers.check = { code: 1, output: noisyBoxciRun(join(gone.workRoot, 'gone.log')).screen }
    const fallback = await gone.delivery().run()
    const said = fallback.kind === 'returned' ? fallback.detail : ''
    expect(said).toContain('没认出是哪个测试没过')
    expect(said).toContain('test 1: 失败（退出码 1）382 秒')
    expect(said).not.toContain('CacheWarm')
  })

  it('发布失败：完整输出超过屏幕输出的上限时，从完整日志里找出开头的报错；只有 ERROR 日志时也留着它', async () => {
    const { answers, delivery, workRoot } = setup()
    const cleanup = Array.from({ length: 2000 }, (_, index) => `{"level":"INFO","msg":"清理临时文件 ${index}","path":"/tmp/build/${'x'.repeat(80)}"}`).join('\n')
    const full = `上传镜像\nfatal: artifact checksum mismatch\n${cleanup}\n`
    expect(full.length).toBeGreaterThan(OUTPUT_CHARS)
    answers.publishLog = full
    answers.publish = { code: 1, output: full.slice(-OUTPUT_CHARS) }
    expect(answers.publish.output).not.toContain('fatal')
    const failed = await delivery().run()
    const detail = failed.kind === 'broken' ? failed.detail : ''
    expect(detail).toContain('发布命令失败（退出码 1）')
    expect(detail).toContain('fatal: artifact checksum mismatch')
    expect(detail).toContain(`完整日志：\`${join(workRoot, 'logs', 'owner-app-7-publish.log')}\``)
    expect(detail).not.toContain('清理临时文件')

    const plain = setup()
    plain.answers.publish = { code: 1, output: '2026-11-20T08:00:00Z INFO deploy start\n2026-11-20T08:00:01Z ERROR deploy failed: healthcheck connection refused\n2026-11-20T08:00:01Z INFO cleanup done' }
    const broken = await plain.delivery().run()
    const said = broken.kind === 'broken' ? broken.detail : ''
    expect(said).toContain('ERROR deploy failed: healthcheck connection refused')
    expect(said).not.toContain('输出是空的')
    expect(said).not.toContain('cleanup done')
  })

  it('检查不过、认不出具体测试：日志里的 ERROR 留着，不当噪声删掉', async () => {
    const { answers, delivery, workRoot } = setup()
    const logFile = join(workRoot, 'run.log')
    writeFileSync(logFile, ['::boxci:: start test 1', ...Array.from({ length: 300 }, (_, index) => `{"level":"INFO","msg":"tick ${index}"}`),
      '{"level":"error","msg":"migrate: relation \\"users\\" does not exist"}', '{"level":"INFO","msg":"bye"}', '::boxci:: end test 1 2 12'].join('\n'))
    answers.check = { code: 1, output: `  test 1: 失败（退出码 2）12 秒\n  日志 ${logFile}` }
    const failed = await delivery().run()
    const detail = failed.kind === 'returned' ? failed.detail : ''
    expect(detail).toContain('没认出是哪个测试没过')
    expect(detail).toContain('relation \\"users\\" does not exist')
    expect(detail).toContain('test 第 1 步失败（退出码 2），12 秒')
  })

  it('中途断了再来：审查、检查已过的提交不重做；已合并、线上已是这次的，直接算上线，不再发布', async () => {
    const { github, codex, shells, delivery } = setup()
    github.state.statuses.set('head1', [{ context: 'bruma/review', state: 'success', description: '' }, { context: 'bruma/check', state: 'success', description: '' }])
    expect(await delivery().run()).toMatchObject({ kind: 'live', merge: 'merge-of-head1' })
    expect(codex.jobs).toEqual([])
    expect(shells.some(item => item.command.startsWith('boxci'))).toBe(false)

    const published = shells.length
    expect(await delivery().run()).toMatchObject({ kind: 'live', merge: 'merge-of-head1' })
    expect(shells.slice(published).some(item => item.command.startsWith('./scripts'))).toBe(false)
  })

  it('合并失败退回原会话；合并后发布失败或线上版本一直对不上，交给人', async () => {
    const merging = setup()
    merging.github.state.mergeFails = 'Pull request is not mergeable: 有冲突'
    expect(await merging.delivery().run()).toMatchObject({ kind: 'returned', stage: 'merge', detail: expect.stringContaining('有冲突') })

    const publishing = setup()
    publishing.answers.publish = { code: 1, output: 'rsync: 连接被拒绝' }
    expect(await publishing.delivery().run()).toMatchObject({ kind: 'broken', stage: 'publish', merge: 'merge-of-head1', detail: expect.stringContaining('连接被拒绝') })

    const verifying = setup()
    verifying.github.state.files.set('.bruma/delivery.yml', 'check: test\npublish: ./ship.sh\nhealth: ssh hub-host curl\nwait: 0.01\n')
    expect(await verifying.delivery().run()).toMatchObject({ kind: 'broken', stage: 'verify', detail: expect.stringContaining('base0') })
  })

  it('发布命令退出码 3（自动能发的都发了、还有一步要人做）：算上线，记 success 不再重发，带上它最后一行说明', async () => {
    const { answers, delivery, github, workRoot } = setup()
    const todo = '这次合并改了数据库的写法，自动发布不动它：先备份数据库，再到线上机器手动重启服务'
    answers.publish = { code: 3, output: `Container acme-web Healthy\n已上线 merge-o：web、router、stats\n${todo}\n` }
    expect(await delivery().run()).toEqual({ kind: 'live', merge: 'merge-of-head1', version: 'merge-of-head1', todo })
    expect(github.state.statuses.get('merge-of-head1')!.find(item => item.context === 'bruma/publish')).toMatchObject({ state: 'success', description: '已上线，还有一步要人做' })
    expect(await delivery().publishState('merge-of-head1')).toMatchObject({ state: 'success' })
    expect(existsSync(join(workRoot, 'logs', 'owner-app-7-publish.log')), '和成功一样删掉发布日志').toBe(false)
    // 没配核对线上版本的项目也一样。
    const plain = setup()
    plain.github.state.files.set('.bruma/delivery.yml', 'check: test\npublish: ./scripts/deploy.sh\n')
    plain.answers.publish = { code: 3, output: todo }
    expect(await plain.delivery().run()).toEqual({ kind: 'live', merge: 'merge-of-head1', todo })
    // 别的非 0 照旧是发布失败。
    const broken = setup()
    broken.answers.publish = { code: 2, output: todo }
    expect(await broken.delivery().run()).toMatchObject({ kind: 'broken', stage: 'publish' })
  })

  it('合并后的发布结果记在合并提交上：上线了记 success；没成记 failure 和第几次', async () => {
    const { answers, delivery } = setup()
    answers.publish = { code: 1, output: '超过 45 分钟，已结束' }
    expect(await delivery().run()).toMatchObject({ kind: 'broken', stage: 'publish', attempt: 1 })
    expect(await delivery().publishState('merge-of-head1')).toMatchObject({ state: 'failure', attempts: 1, at: expect.any(String) })
    expect(await delivery().run()).toMatchObject({ kind: 'broken', attempt: 2 })
    answers.publish = { code: 0, output: '已部署' }
    expect(await delivery().run()).toMatchObject({ kind: 'live', merge: 'merge-of-head1' })
    expect(await delivery().publishState('merge-of-head1')).toMatchObject({ state: 'success' })
    expect(await delivery().delivered('head1')).toBe(true)
    expect(await delivery().delivered('raw')).toBe(false)
  })

  /**
   * 切版本时 git 怎么回：origin 上有 v0.3.5，够得着；这次合进来的提交是 `commits`；版本提交出来是 release1，推上去它就在 main 上。
   * `more` 先答，答了 undefined 再按这里的。
   */
  const releasing = (t: ReturnType<typeof setup>, commits: string[], more: (args: string[]) => string | undefined = () => undefined) => {
    t.answers.git = args => {
      const said = more(args)
      if (said !== undefined) return said
      if (args.includes('ls-remote')) return 'tag0\trefs/tags/v0.3.5\n'
      if (args.includes('--format=%(contents)')) return '### Fixes\n- x\n'
      if (args.includes('-z')) return commits.map(message => `${message}\0`).join('')
      if (args.includes('rev-parse')) return 'release1\n'
      if (args.includes('push')) t.github.state.main.push('release1')
      return undefined
    }
  }

  it('合并后切版本：上一版以来有 feat、fix 这类提交就出一个版本，发布的是版本提交，结果带上版本号，跟着建 GitHub Release；只有 docs、chore 的照旧', async () => {
    const t = setup()
    const checkout = join(t.workRoot, 'deliver', 'app')
    mkdirSync(checkout, { recursive: true })
    writeFileSync(join(checkout, 'package.json'), '{\n  "name": "app",\n  "version": "0.3.5"\n}\n')
    releasing(t, ['fix: handle empty input (#7)'])
    expect(await t.delivery().run()).toEqual({ kind: 'live', merge: 'merge-of-head1', version: 'release1', release: '0.3.6' })
    expect(t.git).toContainEqual(['-C', checkout, 'commit', '-q', '--no-verify', '-m', 'chore: release 0.3.6', '--', 'package.json'])
    expect(t.git).toContainEqual(['-C', checkout, 'tag', '-a', '--cleanup=whitespace', '-m', '### Fixes\n- handle empty input (#7)', 'v0.3.6', 'release1'])
    expect(t.git).toContainEqual(['-C', checkout, 'push', '-q', '--no-verify', '--atomic', 'origin', 'release1:refs/heads/main', 'refs/tags/v0.3.6:refs/tags/v0.3.6'])
    expect(t.github.calls).toContainEqual(['release', 'create', 'v0.3.6', '--repo', 'owner/app', '--title', 'v0.3.6', '--notes', '### Fixes\n- x', '--verify-tag'])
    // 先切版本再发布：发布命令在版本提交上跑，线上版本对的是它；发布结果照旧记在合并提交上。
    expect(t.git.findIndex(call => call.includes('push'))).toBeLessThan(t.git.findIndex(call => call.join(' ') === `-C ${checkout} checkout --detach --force release1`))
    expect(t.shells.find(item => item.command.startsWith('./scripts'))).toMatchObject({ cwd: checkout, env: { BRUMA_COMMIT: 'release1' } })
    expect(t.github.state.statuses.get('merge-of-head1')![0]).toMatchObject({ context: 'bruma/publish', state: 'success' })

    // 只有 docs、chore：不出版本，发布的还是合并的那个提交。
    const quiet = setup()
    releasing(quiet, ['docs: explain usage', 'chore: bump deps'])
    expect(await quiet.delivery().run()).toEqual({ kind: 'live', merge: 'merge-of-head1', version: 'merge-of-head1' })
    expect(quiet.git.some(call => call.includes('commit') || call.includes('push') || call.includes('tag'))).toBe(false)
    expect(quiet.github.calls.some(call => call[0] === 'release')).toBe(false)
  })

  it('项目写了 delivery.version：切版本时在检出里跑它，带上新版本号，它改的文件一起提交；命令失败就不切，照旧发布', async () => {
    const withCommand = () => {
      const t = setup()
      t.github.state.files.set('.bruma/delivery.yml', `${t.github.state.files.get('.bruma/delivery.yml')}version: ./scripts/set-version.sh\n`)
      const checkout = join(t.workRoot, 'deliver', 'app')
      mkdirSync(checkout, { recursive: true })
      writeFileSync(join(checkout, 'Cargo.toml'), 'version = "0.3.5"\n')
      releasing(t, ['fix: x'], args => args.includes('--porcelain') ? ' M Cargo.toml\n' : undefined)
      return { ...t, checkout }
    }
    const t = withCommand()
    expect(await t.delivery().run()).toEqual({ kind: 'live', merge: 'merge-of-head1', version: 'release1', release: '0.3.6' })
    expect(t.shells).toContainEqual({ command: './scripts/set-version.sh', cwd: t.checkout, env: { BRUMA_VERSION: '0.3.6' } })
    expect(t.git).toContainEqual(['-C', t.checkout, 'commit', '-q', '--no-verify', '-m', 'chore: release 0.3.6', '-a'])

    const failed = withCommand()
    failed.answers.version = { code: 1, output: 'sed: Cargo.toml: 没有这个文件' }
    const result = await failed.delivery().run()
    expect(result).toMatchObject({ kind: 'live', version: 'merge-of-head1', unversioned: expect.stringContaining('改版本号的命令失败（退出码 1）：sed: Cargo.toml: 没有这个文件') })
    expect(failed.git.some(call => call.includes('commit') || call.includes('push'))).toBe(false)
  })

  it('版本切不成不挡发布：照旧发布合并的那个提交，结果里带上没切成的原因，不建 Release', async () => {
    const t = setup()
    releasing(t, ['fix: x'], args => { if (args.includes('push')) throw new Error('! [rejected] main -> main (fetch first)'); return undefined })
    const result = await t.delivery().run()
    expect(result).toMatchObject({ kind: 'live', merge: 'merge-of-head1', version: 'merge-of-head1' })
    expect(result).not.toHaveProperty('release')
    expect((result as { unversioned?: string }).unversioned).toContain('版本 0.3.6 推不上 main')
    expect(t.git).toContainEqual(['-C', join(t.workRoot, 'deliver', 'app'), 'tag', '-d', 'v0.3.6'])
    expect(t.github.calls.some(call => call[0] === 'release')).toBe(false)
    expect(t.shells.find(item => item.command.startsWith('./scripts'))).toMatchObject({ env: { BRUMA_COMMIT: 'merge-of-head1' } })
  })

  it('建 GitHub Release 失败不挡：版本照样切好、发布', async () => {
    const t = setup()
    releasing(t, ['feat: x'])
    const gh = t.github.gh
    t.github.gh = async args => { if (args[0] === 'release') throw new Error('HTTP 502'); return gh(args) }
    expect(await t.delivery().run()).toMatchObject({ kind: 'live', release: '0.4.0' })
  })

  it('读不出 tag 上的说明也不挡：版本照样切好、发布的是版本提交', async () => {
    const t = setup()
    const checkout = join(t.workRoot, 'deliver', 'app')
    mkdirSync(checkout, { recursive: true })
    writeFileSync(join(checkout, 'package.json'), '{\n  "name": "app",\n  "version": "0.3.5"\n}\n')
    releasing(t, ['feat: x'], args => { if (args.includes('--format=%(contents)')) throw new Error('git 出错'); return undefined })
    expect(await t.delivery().run()).toMatchObject({ kind: 'live', version: 'release1', release: '0.4.0' })
  })

  it('上一回切好了版本、发布没成：再来时认得出 main 上那个版本提交，不再切，接着发布它，Release 照样补建', async () => {
    const t = setup()
    const checkout = join(t.workRoot, 'deliver', 'app')
    Object.assign(t.github.state.pr, { state: 'closed', merged: true, merge_commit_sha: 'merge1' })
    t.github.state.main.push('merge1', 'release1')
    t.github.state.statuses.set('merge1', [{ context: 'bruma/publish', state: 'failure', description: '第 1 次发布没成' }])
    releasing(t, ['fix: x'], args => args.includes('merge1..FETCH_HEAD') ? 'release1\tmerge1\tchore: release 0.3.6\n' : undefined)
    expect(await t.delivery().run()).toEqual({ kind: 'live', merge: 'merge1', version: 'release1', release: '0.3.6' })
    expect(t.git).toContainEqual(['-C', checkout, 'log', '--format=%H%x09%P%x09%s', 'merge1..FETCH_HEAD'])
    expect(t.git.some(call => call.includes('commit') || call.includes('push') || call.includes('-a') || call.includes('-d') && !call.includes('update-ref'))).toBe(false)
    // 上一回建 Release 可能没成：照样建一次（说明取 tag 上的），建过了 GitHub 会报错，不管。
    expect(t.git).toContainEqual(['-C', checkout, 'tag', '-l', '--format=%(contents)', 'v0.3.6'])
    expect(t.github.calls).toContainEqual(['release', 'create', 'v0.3.6', '--repo', 'owner/app', '--title', 'v0.3.6', '--notes', '### Fixes\n- x', '--verify-tag'])
    expect(t.shells.find(item => item.command.startsWith('./scripts'))).toMatchObject({ env: { BRUMA_COMMIT: 'release1' } })
  })

  it('只改了文档的 PR（拦截规则本不让开，这里兜底）：不检查、不审查、不单独发布，合并后记成跟下一次发布上线', async () => {
    const { github, codex, shells, delivery } = setup()
    github.state.pr.files = ['ROADMAP.md', 'CHANGELOG.md', 'docs/usage.md', 'web/README.md']
    expect(await delivery().run()).toEqual({ kind: 'live', merge: 'merge-of-head1', deferred: true })
    expect(shells).toEqual([])
    expect(codex.jobs, '没起审查').toEqual([])
    expect(github.state.statuses.get('head1')?.find(item => item.context === 'bruma/review')).toMatchObject({ state: 'success', description: '只改了文档，不审查' })
    expect(github.state.pr).toMatchObject({ merged: true })
    expect(await delivery().publishState('merge-of-head1')).toMatchObject({ state: 'success' })
    // 配了检查的项目：头提交上记一笔“只改了文档，不检查”，查绕过时不会当成没检查就合并了。
    expect(github.state.statuses.get('head1')?.find(item => item.context === 'bruma/check')).toMatchObject({ state: 'success', description: '只改了文档，不检查' })
    github.state.closed.push({ number: 7, title: '只改文档', html_url: 'https://github.com/owner/app/pull/7', merged_at: new Date().toISOString(), head: { sha: 'head1' } })
    expect(await bypasses(github.gh, 'owner/app', 'main', '2026-11-16T00:00:00Z', new Set())).toEqual([])
  })

  it('只改了项目配置（.bruma/ 下的，可以带文档）的 PR：照常检查、审查，合并后不单独发布；带了代码的照常发布', async () => {
    const config = setup()
    config.github.state.pr.files = ['.bruma/project.yml', '.bruma/review.md', 'CLAUDE.md']
    expect(await config.delivery().run()).toEqual({ kind: 'live', merge: 'merge-of-head1', deferred: true })
    expect(config.shells.map(item => item.command), '检查照跑，没有发布').toEqual(['boxci run test'])
    expect(config.codex.jobs, '审查照常').toHaveLength(1)
    expect(config.github.state.statuses.get('merge-of-head1')![0]).toMatchObject({ context: 'bruma/publish', state: 'success', description: '只改了项目配置，没单独发布' })

    const mixed = setup()
    mixed.github.state.pr.files = ['.bruma/project.yml', 'app.js']
    expect(await mixed.delivery().run()).toMatchObject({ kind: 'live', version: 'merge-of-head1' })
    expect(mixed.shells.some(item => item.command.startsWith('./scripts/deploy.sh'))).toBe(true)
  })

  it('默认分支只有项目登记、无交付配置时拒绝自动交付；PR 已关闭仍照常识别', async () => {
    const { github, shells, codex, delivery } = setup()
    github.state.files.clear()
    github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test]}\n')
    expect(await delivery('high').run()).toEqual({ kind: 'closed' })
    expect(shells).toEqual([])
    expect(codex.jobs).toEqual([])
    expect(github.state.pr.merged).toBe(false)
    expect(github.calls.some(args => args[0] === 'pr' && args[1] === 'merge')).toBe(false)

    const closed = setup()
    closed.github.state.pr.state = 'closed'
    expect(await closed.delivery().run()).toEqual({ kind: 'closed' })
  })

  it('先检查再审查：检查没过就不审，省下审查', async () => {
    const { codex, answers, delivery } = setup()
    answers.check = { code: 1, output: '1 个测试失败' }
    expect(await delivery().run()).toMatchObject({ kind: 'returned', stage: 'check' })
    expect(codex.jobs).toEqual([])
  })

  it('审查对准目标：工单的目标当验收标准，只问功能做到没、bug 修好没，意见要写触发条件；没有工单就用 PR 标题和说明', async () => {
    const ticketed = setup()
    await ticketed.delivery('xhigh', { goal: '修复：登录后偶尔跳回首页' }).run()
    const prompt = ticketed.codex.jobs[0]!.prompt
    expect(prompt).toContain('PR 要做的事（验收标准）：\n修复：登录后偶尔跳回首页')
    expect(prompt).toContain('要做的功能做到了没有、要修的 bug 修好了没有')
    expect(prompt).toContain('不提风格、命名、重构、可选改进')
    expect(prompt).toContain('写不出触发条件的不报')
    expect(prompt).toContain('不去翻本机的项目目录')
    const plain = setup()
    await plain.delivery().run()
    expect(plain.codex.jobs[0]!.prompt).toContain('加了 /ping')
  })

  it('修 bug 的 PR（fix/、hotfix/ 分支，或标题以 fix 开头）：按 root-cause 判断修在根因上没有，写清 bug 还会在什么条件下出现', async () => {
    const branch = setup()
    branch.github.state.pr.head.ref = 'fix/login-loop'
    await branch.delivery().run()
    expect(branch.codex.jobs[0]!.prompt).toContain('root-cause 技能')
    expect(branch.codex.jobs[0]!.prompt).toContain('在什么条件下这个 bug 还会再出现')
    const titled = setup()
    titled.github.state.pr.title = 'fix: 登录后偶尔跳回首页'
    await titled.delivery().run()
    expect(titled.codex.jobs[0]!.prompt).toContain('root-cause 技能')
    const feature = setup()
    await feature.delivery().run()
    expect(feature.codex.jobs[0]!.prompt).not.toContain('root-cause')
    expect(fixing({ head: { ref: 'bruma/1a2b3c4d' }, title: 'fixture 整理' })).toBe(false)
  })

  it('审查只看代码：文档那几段从 changes.txt 里去掉，提示里说明；认不出路径的段照审', async () => {
    const t = setup()
    t.github.state.pr.files = ['app.js', 'README.md', 'docs/usage.md', 'test/app.spec.js']
    const seen: string[] = []
    const run = t.codex.codex
    t.codex.codex = job => { seen.push(readFileSync(join(job.directory, 'changes.txt'), 'utf8')); return run(job) }
    expect(await t.delivery().run()).toMatchObject({ kind: 'live' })
    expect(seen).toEqual(['diff --git a/app.js b/app.js\n+// head1\ndiff --git a/test/app.spec.js b/test/app.spec.js\n+// head1\n'])
    expect(t.codex.jobs[0]!.prompt).toContain('只审代码')
    const doc = (path: string) => path.endsWith('.md')
    expect(codeDiff('diff --git "a/\\346\\226\\207.md" "b/\\346\\226\\207.md"\n+x\n', doc), '带引号的路径认不出，照审').toContain('+x')
    expect(codeDiff('diff --git a/docs/a.md b/src/a.ts\n+x\n', doc), '文档改名成代码的照审').toContain('+x')
  })

  it('批评：驳回的意见不发回、记在另一种评论里；全被驳回就算通过；下一轮审查看得到被驳回的，不再报', async () => {
    const { github, codex, delivery } = setup()
    const asked: Parameters<Critic>[0][] = []
    const critic: Critic = async input => { asked.push(input); return input.findings.map(() => ({ keep: false, reason: '和目标无关的风格问题' })) }
    codex.reviews.push('{"findings":[{"title":"app.js:3 变量名不好","text":"读起来费劲"}]}')
    expect(await delivery('xhigh', { critic, goal: '加 /ping' }).run()).toMatchObject({ kind: 'live' })
    expect(asked[0]).toMatchObject({ goal: '加 /ping', findings: [{ title: 'app.js:3 变量名不好' }] })
    expect(asked[0]!.diff.length).toBeGreaterThan(0)
    expect(github.state.comments[0]).toMatch(/^<!-- bruma:critic -->\n第 1 轮审查的这些意见被批评驳回/)
    expect(github.state.comments[0]).toContain('驳回理由：和目标无关的风格问题')
    expect(github.state.statuses.get('head1')!.find(item => item.context === 'bruma/review')).toMatchObject({ state: 'success' })

    // 下一个 PR 头：审查提示词里带上之前被驳回的，叫它别再报
    Object.assign(github.state.pr, { state: 'open', merged: false, merge_commit_sha: null, merged_at: null })
    github.state.pr.head.sha = 'head2'
    await delivery('xhigh', { critic }).run()
    expect(codex.jobs.at(-1)!.prompt).toContain('之前被批评驳回了，不要再报')
    expect(codex.jobs.at(-1)!.prompt).toContain('app.js:3 变量名不好')
  })

  it('批评只驳回一部分：留下的发回作者，不算进被驳回的；批评出错就全部保留并写明没经过批评，报错原文只进执行方日志', async () => {
    const two = '{"findings":[{"title":"app.js:3 密钥写死","text":"任何人看到代码就拿到密钥"},{"title":"app.js:9 缩进","text":"不好看"}]}'
    const partly = setup()
    partly.codex.reviews.push(two)
    const critic: Critic = async () => [{ keep: true, reason: '真泄露' }, { keep: false, reason: '风格' }]
    const result = await partly.delivery('xhigh', { critic }).run()
    expect(result).toMatchObject({ kind: 'returned', stage: 'review' })
    const detail = result.kind === 'returned' ? result.detail : ''
    expect(detail).toContain('app.js:3 密钥写死')
    expect(detail).not.toContain('app.js:9 缩进')
    expect(partly.github.state.comments.some(body => body.startsWith('<!-- bruma:critic -->') && body.includes('app.js:9 缩进'))).toBe(true)

    const broken = setup()
    broken.codex.reviews.push(two)
    // 报错原文带着批评模型名和模型网关的回复：意见评论贴在 GitHub 上，公开仓库人人看得到。
    const failing: Critic = async () => { throw new Error('批评（critic-model-x）返回 HTTP 502：gateway says no route') }
    const kept = await broken.delivery('xhigh', { critic: failing }).run()
    const text = kept.kind === 'returned' ? kept.detail : ''
    expect(text).toContain('app.js:9 缩进')
    expect(text).toContain('（批评没跑成，意见没经过批评）')
    const review = broken.github.state.comments.find(body => body.startsWith('<!-- bruma:review -->'))!
    expect(review).toContain('批评没跑成，意见没经过批评')
    for (const leaked of ['critic-model-x', 'HTTP 502', 'gateway says no route']) {
      expect(review, '评论里不带报错原文').not.toContain(leaked)
      expect(text, '打回说明（通知、交给修的会话）里也不带').not.toContain(leaked)
    }
    expect(broken.logs).toEqual(['owner/app#7 的批评没跑成，意见原样发回：批评（critic-model-x）返回 HTTP 502：gateway says no route'])
  })

  it('配置和审查回复写错时说清楚', () => {
    expect(parseDeliveryConfig('check: [test, build]\nmerge: rebase')).toEqual({ check: ['test', 'build'], merge: 'rebase', wait: 120 })
    expect(() => parseDeliveryConfig('merge: fast')).toThrow(DeliveryError)
    expect(() => parseDeliveryConfig('deploy: x')).toThrow('不认识 deploy')
    expect(parseDeliveryConfig('version: ./scripts/set-version.sh')).toMatchObject({ version: './scripts/set-version.sh' })
    expect(() => parseDeliveryConfig('version: [a, b]')).toThrow('version 要写成一段文字')
    expect(parseFindings('想了想。\n{"findings":[]}')).toEqual([])
    // repeat 只认“轮-条”；写错了当没写，多余的字段不带出去。
    expect(parseFindings('{"findings":[{"title":"a","text":"b","repeat":"2-1"},{"title":"c","text":"d","repeat":"第二轮"},{"title":"e","text":"f","extra":1}]}'))
      .toEqual([{ title: 'a', text: 'b', repeat: '2-1' }, { title: 'c', text: 'd' }, { title: 'e', text: 'f' }])
    expect(() => parseFindings('看起来没问题')).toThrow('可读的 JSON')
  })
})

describe('project.yml 里的交付配置', () => {
  const PROJECT = 'description: 练手项目\nstages:\n  test:\n    - npm test\ndelivery:\n  check: test\n  publish: ./scripts/deploy.sh\n'

  it('取 delivery 那一段；check 的阶段要在 stages 里有；未启用 delivery 不应解析成默认交付', () => {
    expect(deliveryFrom('.bruma/project.yml', PROJECT)).toEqual({ check: ['test'], merge: 'squash', wait: 120, publish: './scripts/deploy.sh' })
    expect(() => deliveryFrom('.bruma/project.yml', 'description: 练手项目\n')).toThrow('没有启用自动交付')
    expect(() => deliveryFrom('.bruma/project.yml', 'description: x\ndelivery:\n  check: build\n')).toThrow('stages 里没有这个阶段')
    expect(() => deliveryFrom('.bruma/project.yml', 'description: x\ndelivery:\n  deploy: x\n')).toThrow('delivery 里不认识 deploy')
    expect(() => deliveryFrom('.bruma/project.yml', 'delivery:\n  merge: squash\n')).toThrow('要写 description')
  })

  it('evaluate 阶段必须存在，JUnit 输出、目录和范例路径由项目配置声明', () => {
    const project = ['description: app', 'stages:', '  test: [npm test]', '  eval: [npm run eval]', 'delivery:', '  check: test', '  evaluate:', '    stage: eval', '    dir: tests/eval', '    junit: $OUT/eval.xml', '    examples: [tests/example.spec.ts]', ''].join('\n')
    expect(deliveryFrom('.bruma/project.yml', project).evaluate).toEqual({ stage: 'eval', dir: 'tests/eval', junit: '$OUT/eval.xml', examples: ['tests/example.spec.ts'] })
    const missingStage = ['description: app', 'stages: {test: [npm test]}', 'delivery: {evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}', ''].join('\n')
    expect(() => deliveryFrom('.bruma/project.yml', missingStage)).toThrow('stages 里没有这个阶段')
  })

  it('只认非空的 project.yml delivery；只有旧 delivery.yml 时继续兼容，project.yml 存在但未启用时不回退旧文件', async () => {
    const files = new Map([['.bruma/project.yml', PROJECT], ['.bruma/delivery.yml', 'merge: rebase\n']])
    const read = async (path: string) => files.get(path)
    expect(await findDelivery(read)).toMatchObject({ path: '.bruma/project.yml', config: { publish: './scripts/deploy.sh' } })
    files.set('.bruma/project.yml', 'description: app\n')
    expect(await findDelivery(read)).toBeUndefined()
    files.delete('.bruma/project.yml')
    expect(await findDelivery(read)).toMatchObject({ path: '.bruma/delivery.yml', config: { merge: 'rebase' } })
    files.clear()
    expect(await findDelivery(read)).toBeUndefined()
  })

  it('交付和查绕过都读 project.yml', async () => {
    const shipped = setup()
    shipped.github.state.files.delete('.bruma/delivery.yml')
    shipped.github.state.files.set('.bruma/project.yml', PROJECT)
    expect(await shipped.delivery().run()).toMatchObject({ kind: 'live', merge: 'merge-of-head1' })
    expect(shipped.shells.some(call => call.command === './scripts/deploy.sh')).toBe(true)

    const github = fakeGitHub()
    github.state.files.delete('.bruma/delivery.yml')
    github.state.files.set('.bruma/project.yml', PROJECT)
    github.state.closed.push({ number: 12, title: 'PR 12', html_url: 'https://github.com/owner/app/pull/12', merged_at: '2026-11-17T08:00:00Z', head: { sha: 'raw' } })
    const found = await bypasses(github.gh, 'owner/app', 'main', '2026-11-16T00:00:00Z', new Set(), Date.now(), 'acme')
    expect(found.map(item => item.key)).toEqual(['bypass|owner/app#12'])
    // 通知第一行开头是项目名和 PR 编号；没给项目名时用仓库名。
    expect(found[0]!.text).toMatch(/^【acme #12】\*\*PR 没走交付就合并了\*\*/)
    const unnamed = await bypasses(github.gh, 'owner/app', 'main', '2026-11-16T00:00:00Z', new Set())
    expect(unnamed[0]!.text).toMatch(/^【app #12】/)
  })
})

describe('评估结果恢复', () => {
  it.each([
    ['JUnit 完整路径', 'tests/eval/test_pr7_login.spec.ts'],
    ['pytest 模块路径', 'tests.eval.test_pr7_login'],
  ])('%s classname 中的失败仍阻断交付', async (_label, classname) => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test], eval: [npm run eval]}\ndelivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}\n')
    t.answers.judge = () => JSON.stringify({ files: [{ path: 'tests/eval/test_pr7_login.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_login.spec.ts', name: 'login', kind: 'acceptance', scenario: 'login', expect: 'denied' }], gaps: [] })
    t.answers.junit = `<testsuite><testcase classname="${classname}" name="login"><failure>unexpected allow</failure></testcase></testsuite>`

    const result = await t.delivery('xhigh', { eval: true }).run()

    expect(result).toMatchObject({ kind: 'returned', stage: 'evaluation' })
    expect(t.github.calls.some(args => args[0] === 'pr' && args[1] === 'merge')).toBe(false)
  })

  it('没有任何有效 evaluator 用例结果时不写审查成功', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test], eval: [npm run eval]}\ndelivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}\n')
    t.answers.junit = '<testsuite><testcase classname="project.existing" name="unrelated"/><testcase classname="tests.eval" name="ping"><skipped/></testcase></testsuite>'

    await expect(t.delivery('xhigh', { eval: true }).run()).rejects.toThrow(/No evaluator case produced a valid JUnit result/)
    expect(t.github.state.statuses.get('head1')?.some(item => item.context === 'bruma/review' && item.state === 'success')).toBe(false)
    expect(t.github.calls.some(args => args[0] === 'pr' && args[1] === 'merge')).toBe(false)
  })

  it('评估测试跑不起来时交给评估者修一次，再重新执行', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test], eval: [npm run eval]}\ndelivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: $OUT/eval.xml}}\n')
    const calls: any[] = []
    const answer = (input: any, content = 'test(1)') => JSON.stringify({ files: [{ path: 'tests/eval/test_pr7_ping.spec.ts', content }], cases: [{ file: 'tests/eval/test_pr7_ping.spec.ts', name: 'ping', kind: 'acceptance', scenario: 'GET /ping returns status', expect: '200', goalRelated: true }], gaps: [] })
    t.answers.judge = input => { calls.push(input); return answer(input, input.repair ? 'test(1) // repaired runner' : 'test(1)') }
    t.answers.junit = '<testsuite><testcase classname="tests.eval" name="ping"><error>import failed</error></testcase></testsuite>'
    const result = await t.delivery('xhigh', { eval: true, judge: async input => t.answers.judge(input) }).run()
    expect(result).toMatchObject({ kind: 'live' })
    expect(calls.filter(input => input.repair)).toHaveLength(1)
    expect(calls.find(input => input.repair).repair).toContain('Execution error')
  })

  it('同一头提交重试时从包含 JSON 正文和诊断报告的评估评论恢复原结果', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', [
      'description: app', 'stages:', '  test: [npm test]', '  eval: [npm run eval]', 'delivery:',
      '  check: test', '  merge: squash', '  evaluate:', '    stage: eval', '    dir: tests/eval', '    junit: $OUT/eval.xml', '',
    ].join('\n'))
    t.github.state.refs.set('refs/bruma/eval/7', JSON.stringify({ head: 'head1', base: 'main', evaluation: { files: [{ path: 'tests/eval/test_pr7_ping.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_ping.spec.ts', name: 'ping', kind: 'acceptance', scenario: 'GET /ping', expect: '200' }], gaps: [] } }))
    const saved = { files: [{ path: 'tests/eval/test_pr7_ping.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_ping.spec.ts', name: 'ping', kind: 'acceptance', scenario: 'GET /ping', expect: '200' }], gaps: [] }
    t.github.state.refs.set('refs/bruma/eval/7', JSON.stringify({ head: 'head1', base: 'main', evaluation: saved }))
    t.answers.junit = '<testsuite><testcase classname="tests.eval.test_pr7_ping" name="ping"/></testsuite>'
    const result = await t.delivery('xhigh', { eval: true, judge: async () => JSON.stringify(saved) }).run()
    expect(result).toMatchObject({ kind: 'live' })
    expect(t.git.some(args => args.some(arg => arg.includes('refs/bruma/eval/7')))).toBe(true)
    expect(t.github.state.refs.has('refs/bruma/eval/7')).toBe(false)
  })

  it('对评估测试加入 PR 与默认分支的合并结果比较，命中配置的高风险路径时等待独立确认', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test], eval: [npm run eval]}\ndelivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}\n')
    t.github.state.pr.files = ['src/auth/login.ts']
    t.github.state.pr.body = 'Change src/auth/login.ts'
    t.github.state.pr.labels = [{ name: '完整流程' }]
    t.answers.numstat = '1\t0\tsrc/auth/login.ts\0'
    const requests: any[] = []
    const saved = { files: [{ path: 'tests/eval/test_pr7_login.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_login.spec.ts', name: 'login', kind: 'suspect', scenario: 'expired login', expect: 'denied' }], gaps: [] }
    t.answers.junit = '<testsuite><testcase classname="tests.eval.test_pr7_login" name="login"/></testsuite>'
    t.github.state.refs.set('refs/bruma/eval/7', JSON.stringify({ head: 'head1', base: 'main', evaluation: saved }))
    const result = await t.delivery('xhigh', { eval: true, judge: async () => JSON.stringify(saved), confirmPaths: ['src/auth/**'], requestApproval: async request => { requests.push(request) } }).run()
    expect(result).toMatchObject({ kind: 'unavailable', detail: expect.stringContaining('高风险') })
    expect(requests).toMatchObject([{ reason: 'high-risk', head: 'head1' }])
    expect(t.github.calls.some(args => args.some(arg => arg.includes('--match-head-commit')))).toBe(false)
  })

  it('怀疑测试失败时先打回作者，不替作者发起争议', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', ['description: app', 'stages: {test: [npm test], eval: [npm run eval]}', 'delivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}', ''].join('\n'))
    t.answers.judge = input => JSON.stringify({ files: [{ path: 'tests/eval/test_pr7_login.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_login.spec.ts', name: 'login', kind: 'suspect', scenario: input.goal, expect: 'denied' }], gaps: [] })
    t.answers.junit = '<testsuite><testcase classname="test_pr7_login" name="login"><failure>unexpected allow</failure></testcase></testsuite>'
    t.answers.git = args => args.some(arg => arg.includes('rev-parse')) || args.includes('ls-remote') ? 'commit-pr' : undefined
    const requests: any[] = []
    const result = await t.delivery('xhigh', { eval: true, requestApproval: async request => { requests.push(request) } }).run()
    expect(result).toMatchObject({ kind: 'returned', stage: 'evaluation' })
    expect(requests).toEqual([])
  })

  it('仅对当前评估引用和头提交的逐测试裁决生效，并记录反例理由', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', ['description: app', 'stages: {test: [npm test], eval: [npm run eval]}', 'delivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}', ''].join('\n'))
    t.answers.judge = input => JSON.stringify({ files: [{ path: 'tests/eval/test_pr7_ping.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_ping.spec.ts', name: 'ping', kind: 'acceptance', scenario: input.goal, expect: '200' }], gaps: [] })
    t.answers.junit = '<testsuite><testcase classname="test_pr7_ping" name="ping"><failure>wrong response</failure></testcase></testsuite>'
    const approval = { pr: 'owner/app#7', head: 'head1', at: 'now', reason: 'evaluator-dispute', decision: 'counterexample', evalRef: 'refs/bruma/eval/7', testId: 'tests/eval/test_pr7_ping.spec.ts::ping', kind: 'acceptance', scenario: 'GET /ping', expect: '200', failure: 'wrong response', rationale: '场景与需求无关' }
    const result = await t.delivery('xhigh', { eval: true, approvals: [approval] }).run()
    expect(result).toMatchObject({ kind: 'live' })
    expect(t.github.state.comments.some(body => body.includes('场景与需求无关'))).toBe(true)
  })

  it('默认分支同样失败但 PR 明确声明改动相关路径时仍然阻断', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', ['description: app', 'stages: {test: [npm test], eval: [npm run eval]}', 'delivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: $OUT/eval.xml}}', ''].join('\n'))
    t.github.state.pr.files = ['src/auth.ts']
    t.github.state.pr.body = 'Change src/auth.ts so expired tokens are rejected'
    t.answers.junit = '<testsuite><testcase classname="test_pr7_token" name="expired"><failure>expected reject</failure></testcase></testsuite>'
    t.answers.judge = input => JSON.stringify({ files: [{ path: 'tests/eval/test_pr7_token.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_token.spec.ts', name: 'expired', kind: 'suspect', scenario: 'expired tokens are rejected', expect: 'reject', goalRelated: true }], gaps: [] })
    const result = await t.delivery('xhigh', { eval: true, goal: 'Change src/auth.ts so expired tokens are rejected' }).run()
    expect(result).toMatchObject({ kind: 'returned', stage: 'evaluation' })
  })

  it('作者修复后只重跑失败项，并在分批修复中保留之前通过的测试文件', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test], eval: [npm run eval]}\ndelivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}\n')
    t.github.state.pr.labels = [{ name: '完整流程' }]
    const cases = [
      { file: 'tests/eval/test_pr7_auth.spec.ts', name: 'allowed', kind: 'acceptance', scenario: 'allowed request', expect: '200' },
      { file: 'tests/eval/test_pr7_auth_other.spec.ts', name: 'denied', kind: 'acceptance', scenario: 'denied request', expect: '403' },
    ]
    t.answers.judge = () => JSON.stringify({ files: cases.map(item => ({ path: item.file, content: 'tests' })), cases, gaps: [] })
    t.answers.junit = '<testsuite><testcase classname="test_pr7_auth" name="allowed"/><testcase classname="test_pr7_auth_other" name="denied"><failure>expected 403</failure></testcase></testsuite>'
    const context = (name: string) => 'bruma/eval/' + createHash('sha256').update(cases.find(item => item.name === name)!.file + '::' + name).digest('hex').slice(0, 16)
    t.github.state.statuses.set('old', [
      { context: context('allowed'), state: 'success', description: '', created_at: '2026-12-01' },
      { context: context('denied'), state: 'failure', description: '', created_at: '2026-12-01' },
    ])
    t.github.state.statuses.set('head1', [
      { context: context('denied'), state: 'failure', description: '', created_at: '2026-12-02' },
    ])
    t.github.state.statuses.set('base0', [
      { context: context('allowed'), state: 'success', description: '', created_at: '2026-12-01' },
      { context: context('denied'), state: 'success', description: '', created_at: '2026-12-01' },
    ])
    const gh = t.github.gh
    t.github.gh = async args => args.some(arg => arg.includes('pulls/7/commits'))
      ? ['old', 'head1'].join('\n') : gh(args)
    const result = await t.delivery('xhigh', { eval: true }).run()
    expect(result).toMatchObject({ kind: 'returned', stage: 'evaluation' })
    expect(t.shells.filter(item => item.command.startsWith('boxci run eval'))).toHaveLength(2)
    expect(t.git.some(args => args.includes('add') && args.includes('-A'))).toBe(true)
  })

  it('fetch PR ref 后发现 head 改变时不把新 head 的结果写到旧 head', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test], eval: [npm run eval]}\ndelivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}\n')
    const defaultGit = t.answers.git
    t.answers.git = args => {
      if (args.includes('fetch') && args.some(arg => arg.includes('refs/pull/7/head:refs/bruma/pr/7'))) t.github.state.pr.head.sha = 'head2'
      if (args.includes('rev-parse') && args.some(arg => arg.includes('refs/bruma/pr/7'))) return 'head2'
      return defaultGit?.(args)
    }

    await expect(t.delivery('xhigh', { eval: true }).run()).rejects.toThrow()
    expect(t.github.state.statuses.get('head1')?.some(item => item.context.startsWith('bruma/eval/'))).toBe(false)
  })

  it('第 101 个文件和 rename 的旧路径参与高风险确认及 evaluator 输入', async () => {
    const t = setup()
    t.github.state.pr.labels = [{ name: '完整流程' }]
    t.github.state.pr.files = Array.from({ length: 100 }, (_, index) => `src/file-${index}.ts`)
    t.github.state.pr.files[99] = { filename: 'src/ordinary.ts', previous_filename: 'src/protected/renamed.ts' } as any
    t.github.state.pr.files.push('src/extra.ts')
    const gh = t.github.gh
    t.github.gh = async args => {
      if (args.some(arg => arg.includes('--paginate')) && args.some(arg => arg.includes('/pulls/7/files'))) return ['src/file-0.ts', 'src/protected/renamed.ts', 'src/extra.ts'].join('\n')
      return gh(args)
    }
    const requests: any[] = []
    const result = await t.delivery('xhigh', { confirmPaths: ['src/protected/**'], requestApproval: async request => { requests.push(request) } }).run()
    expect(result).toMatchObject({ kind: 'unavailable' })
    expect(requests).toHaveLength(1)
  })

  it('旧格式反例已存在时不重复追加新格式记录', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test], eval: [npm run eval]}\ndelivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}\n')
    t.answers.judge = input => JSON.stringify({ files: [{ path: 'tests/eval/test_pr7_ping.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_ping.spec.ts', name: 'ping', kind: 'acceptance', scenario: 'GET /ping', expect: '200' }], gaps: [] })
    t.answers.junit = '<testsuite><testcase classname="test_pr7_ping" name="ping"><failure>wrong response</failure></testcase></testsuite>'
    const approval = { pr: 'owner/app#7', head: 'head1', at: 'now', reason: 'evaluator-dispute', decision: 'counterexample', evalRef: 'refs/bruma/eval/7', testId: 'tests/eval/test_pr7_ping.spec.ts::ping', kind: 'acceptance', scenario: 'GET /ping', expect: '200', failure: 'wrong response', rationale: '反例', evidence: 'evidence' }
    t.github.state.comments.push('<!-- bruma:evaluation-counterexample -->\n' + JSON.stringify({ evalRef: approval.evalRef, testId: approval.testId, rationale: approval.rationale, evidence: approval.evidence }))
    await t.delivery('xhigh', { eval: true, approvals: [approval] }).run()
    expect(t.github.state.comments.filter(body => body.startsWith('<!-- bruma:evaluation-counterexample -->'))).toHaveLength(1)
  })

  it('不同 head 的待决争议分别生成绑定各自 head 的审批', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test], eval: [npm run eval]}\ndelivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}\n')
    t.answers.judge = () => JSON.stringify({ files: [{ path: 'tests/eval/test_pr7_ping.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_ping.spec.ts', name: 'ping', kind: 'acceptance', scenario: 'ping', expect: '200' }], gaps: [] })
    const dispute = (head: string, evidence: string) => '<!-- bruma:dispute -->\n' + JSON.stringify({ head, evalRef: 'refs/bruma/eval/7', test: { testId: 'tests/eval/test_pr7_ping.spec.ts::ping' }, evidence })
    t.github.state.comments.push(dispute('old', 'evidence A'), dispute('head1', 'evidence B'))
    const gh = t.github.gh
    t.github.gh = async args => args.some(arg => arg.includes('pulls/7/commits')) ? 'old\nhead1' : gh(args)
    const requests: any[] = []

    const result = await t.delivery('xhigh', { eval: true, requestApproval: async request => { requests.push(request) } }).run()

    expect(result).toMatchObject({ kind: 'unavailable' })
    expect(requests.map(request => [request.head, request.evidence])).toEqual([['old', expect.stringContaining('evidence A')], ['head1', expect.stringContaining('evidence B')]])
  })

  it('旧 head 已裁定无效的测试不会用旧失败状态阻断新 head', async () => {
    const t = setup()
    t.github.state.files.delete('.bruma/delivery.yml')
    t.github.state.files.set('.bruma/project.yml', 'description: app\nstages: {test: [npm test], eval: [npm run eval]}\ndelivery: {check: test, evaluate: {stage: eval, dir: tests/eval, junit: eval.xml}}\n')
    t.answers.judge = () => JSON.stringify({ files: [{ path: 'tests/eval/test_pr7_ping.spec.ts', content: 'test(1)' }], cases: [{ file: 'tests/eval/test_pr7_ping.spec.ts', name: 'ping', kind: 'acceptance', scenario: 'ping', expect: '200' }], gaps: [] })
    t.answers.junit = '<testsuite><testcase classname="test_pr7_ping" name="ping"><failure>old failure</failure></testcase></testsuite>'
    const context = 'bruma/eval/' + createHash('sha256').update('tests/eval/test_pr7_ping.spec.ts::ping').digest('hex').slice(0, 16)
    t.github.state.statuses.set('old', [{ context, state: 'failure', description: 'old failure' }])
    const approval = { pr: 'owner/app#7', head: 'old', at: 'now', reason: 'evaluator-dispute', decision: 'invalid', evalRef: 'refs/bruma/eval/7', testId: 'tests/eval/test_pr7_ping.spec.ts::ping' }
    const gh = t.github.gh
    t.github.gh = async args => args.some(arg => arg.includes('pulls/7/commits')) ? 'old\nhead1' : gh(args)

    const result = await t.delivery('xhigh', { eval: true, approvals: [approval] }).run()

    expect(result).toMatchObject({ kind: 'live' })
  })
})

describe('查绕过交付', () => {
  const since = '2026-11-16T00:00:00Z'
  const merged = (number: number, sha: string) => ({ number, title: `PR ${number}`, html_url: `https://github.com/owner/app/pull/${number}`, merged_at: '2026-11-17T08:00:00Z', head: { sha } })

  it('交付合并的 PR、属于 PR 的提交都不算；没走审查就合并的 PR、直推的提交各说一次', async () => {
    const github = fakeGitHub()
    github.state.statuses.set('ok1', [{ context: 'bruma/check', state: 'success', description: '' }, { context: 'bruma/review', state: 'success', description: '' }])
    github.state.statuses.set('half', [{ context: 'bruma/review', state: 'success', description: '' }])
    github.state.closed.push(merged(11, 'ok1'), merged(12, 'raw'), merged(13, 'half'), { ...merged(14, 'old'), merged_at: '2026-11-10T00:00:00Z' }, { ...merged(15, 'x'), merged_at: null })
    github.state.pushed.push({ sha: 'aaa1111', message: 'PR 11 的合并', author: 'bruma', pr: 11 }, { sha: 'bbb2222', message: '顺手改个配置\n\n细节', author: 'me' })
    const seen = new Set<string>()
    const found = await bypasses(github.gh, 'owner/app', 'main', since, seen)
    expect(found.map(item => item.key)).toEqual(['bypass|owner/app#12', 'bypass|owner/app#13', 'bypass|owner/app@bbb2222'])
    expect(found[0]!.text).toContain('没有审查和检查通过的记录，已经进了 main，看一眼要不要补审：https://github.com/owner/app/pull/12')
    expect(found[2]!.text).toContain('**有提交没走 PR 直接推进了 main**（顺手改个配置）\n\nbbb2222（me），不是 bruma ship 合入的：')
    // 看过的不再查，也不再报。只剩读配置（先找 project.yml、再找 delivery.yml）和三个列表。
    const calls = github.calls.length
    expect(await bypasses(github.gh, 'owner/app', 'main', since, seen)).toEqual([])
    expect(github.calls.length - calls).toBe(5)
  })

  it('刚接入交付的仓库：接入之前合并的 PR、直推的提交，以及接入那一下本身，都不算绕过', async () => {
    const github = fakeGitHub()
    github.state.configured = ['2026-11-17T10:00:00Z']
    github.state.closed.push(merged(12, 'raw'), { ...merged(16, 'onboard'), merged_at: '2026-11-17T10:00:00Z' }, { ...merged(17, 'late'), merged_at: '2026-11-17T12:00:00Z' })
    github.state.pushed.push(
      { sha: 'ccc3333', message: '接入前直推', author: 'me', date: '2026-11-17T09:00:00Z' },
      { sha: 'ddd4444', message: '接入交付', author: 'me', date: '2026-11-17T10:00:00Z' },
      { sha: 'eee5555', message: '接入后直推', author: 'me', date: '2026-11-17T11:00:00Z' },
    )
    const found = await bypasses(github.gh, 'owner/app', 'main', since, new Set())
    expect(found.map(item => item.key)).toEqual(['bypass|owner/app#17', 'bypass|owner/app@eee5555'])
    expect(github.calls.some(args => args.some(arg => arg.includes('since=2026-11-17T10%3A00%3A00.000Z')))).toBe(true)
  })

  it('接入的那个 PR 合并时间比它生成的提交晚一秒，也不算绕过（按提交认）', async () => {
    const github = fakeGitHub()
    github.state.configured = ['2026-11-20T03:52:54Z']
    github.state.onboarded = 'onboard-merge'
    github.state.closed.push({ ...merged(3, 'onboard-head'), merged_at: '2026-11-20T03:52:55Z', merge_commit_sha: 'onboard-merge' },
      { ...merged(5, 'late'), merged_at: '2026-11-20T03:52:56Z', merge_commit_sha: 'late-merge' })
    const found = await bypasses(github.gh, 'owner/app', 'main', since, new Set())
    expect(found.map(item => item.key)).toEqual(['bypass|owner/app#5'])
  })

  it('PR 合并出来的提交不算直推；刚推上来、GitHub 还没关联上 PR 的提交先不算，过一阵还查不到才算', async () => {
    const github = fakeGitHub()
    github.state.statuses.set('ok1', [{ context: 'bruma/check', state: 'success', description: '' }, { context: 'bruma/review', state: 'success', description: '' }])
    github.state.closed.push({ ...merged(18, 'ok1'), merge_commit_sha: 'fff6666' })
    github.state.pushed.push(
      { sha: 'fff6666', message: 'PR 18 (#18)', author: 'me', date: '2026-11-17T12:00:00Z' },
      { sha: 'ggg7777', message: '刚推上来', author: 'me', date: '2026-11-17T12:03:00Z' },
    )
    const seen = new Set<string>()
    expect(await bypasses(github.gh, 'owner/app', 'main', since, seen, Date.parse('2026-11-17T12:05:00Z'))).toEqual([])
    const later = await bypasses(github.gh, 'owner/app', 'main', since, seen, Date.parse('2026-11-17T12:20:00Z'))
    expect(later.map(item => item.key)).toEqual(['bypass|owner/app@ggg7777'])
  })

  it('只改文档的直推不算绕过（以前放行的 CLAUDE.md、ROADMAP 直推，执行方重装后还会再扫到最近两天的；CHANGELOG 不再定版本号）；带了别的照旧算', async () => {
    const github = fakeGitHub()
    github.state.pushed.push(
      { sha: 'doc1111', message: '更新 ROADMAP', author: 'me', files: ['ROADMAP.md', 'CLAUDE.md'] },
      { sha: 'log2222', message: '只改 CHANGELOG', author: 'me', files: ['CHANGELOG.md'] },
      { sha: 'mix3333', message: '文档带代码', author: 'me', files: ['README.md', 'app.js'] },
    )
    const found = await bypasses(github.gh, 'owner/app', 'main', since, new Set())
    expect(found.map(item => item.key)).toEqual(['bypass|owner/app@mix3333'])
  })

  it('交付切版本推上来的提交不算绕过；标题一样却带了代码的照旧算', async () => {
    const github = fakeGitHub()
    github.state.pushed.push({ sha: 'rel5555', message: 'chore: 发布 0.3.6', author: 'me', files: ['CHANGELOG.md', 'package.json'] },
      { sha: 'fake666', message: 'chore: 发布 0.3.7', author: 'me', files: ['CHANGELOG.md', 'app.js'] })
    expect((await bypasses(github.gh, 'owner/app', 'main', since, new Set())).map(item => item.key)).toEqual(['bypass|owner/app@fake666'])
    // 项目写了 delivery.version：版本提交动哪些文件由它的命令定，只认标题。
    const custom = fakeGitHub()
    custom.state.files.set('.bruma/delivery.yml', 'review: .bruma/review.md\nversion: ./scripts/set-version.sh\n')
    custom.state.pushed.push({ sha: 'rel7777', message: 'chore: 发布 2.8.1', author: 'me', files: ['CHANGELOG.md', 'Cargo.toml', 'Cargo.lock', 'src-tauri/tauri.conf.json'] },
      { sha: 'raw8888', message: 'fix: 自己推的', author: 'me', files: ['Cargo.toml'] })
    expect((await bypasses(custom.gh, 'owner/app', 'main', since, new Set())).map(item => item.key)).toEqual(['bypass|owner/app@raw8888'])
    custom.state.files.set('.bruma/delivery.yml', 'review: .bruma/review.md\n')
    expect((await bypasses(custom.gh, 'owner/app', 'main', since, new Set())).map(item => item.key).sort(), '没写 delivery.version 的项目照旧看文件').toEqual(['bypass|owner/app@raw8888', 'bypass|owner/app@rel7777'])
  })

  it('bruma ship 合入的提交认它记的状态：免检的、直通且检查通过的不算绕过；直通却没有检查通过的、没有记录的照旧算，并说清为什么', async () => {
    const github = fakeGitHub()
    const lane = (description: string) => ({ context: 'bruma/lane', state: 'success', description })
    const check = { context: 'bruma/check', state: 'success', description: '' }
    github.state.pushed.push(
      { sha: 'ship111', message: 'fix: ship 直通合入的', author: 'me' },
      { sha: 'docs222', message: 'docs: ship 免检合入的', author: 'me', files: ['docs/hub.md', 'CHANGELOG.md'] },
      { sha: 'half333', message: 'fix: 直通但没检查', author: 'me' },
      { sha: 'raw4444', message: 'fix: 自己推的', author: 'me' },
    )
    github.state.statuses.set('ship111', [lane('直通：小改动：1 个文件 4 行，没碰关键路径'), check])
    github.state.statuses.set('docs222', [lane('免检：只改了文档：docs/hub.md、CHANGELOG.md')])
    github.state.statuses.set('half333', [lane('直通：小改动：1 个文件 4 行，没碰关键路径')])
    const found = await bypasses(github.gh, 'owner/app', 'main', since, new Set())
    expect(found.map(item => item.key).sort()).toEqual(['bypass|owner/app@half333', 'bypass|owner/app@raw4444'])
    const text = (sha: string) => found.find(item => item.key.endsWith(sha))!.text
    expect(text('half333')).toContain('是 bruma ship 直通合入的，但没有检查通过的记录')
    expect(text('raw4444')).toContain('不是 bruma ship 合入的')
    // 没配检查的项目：直通的有记录就够了。
    const loose = fakeGitHub()
    loose.state.files.set('.bruma/delivery.yml', 'review: .bruma/review.md\n')
    loose.state.pushed.push({ sha: 'ship555', message: 'fix', author: 'me' })
    loose.state.statuses.set('ship555', [lane('直通：小改动')])
    expect(await bypasses(loose.gh, 'owner/app', 'main', since, new Set())).toEqual([])
  })

  it('没配检查的项目只要审查通过；没接入交付的仓库直接跳过', async () => {
    const github = fakeGitHub()
    github.state.files.set('.bruma/delivery.yml', 'review: .bruma/review.md\n')
    github.state.statuses.set('ok1', [{ context: 'bruma/review', state: 'success', description: '' }])
    github.state.closed.push(merged(11, 'ok1'))
    expect(await bypasses(github.gh, 'owner/app', 'main', since, new Set())).toEqual([])
    github.state.files.delete('.bruma/delivery.yml')
    github.state.closed.push(merged(12, 'raw'))
    expect(await bypasses(github.gh, 'owner/app', 'main', since, new Set())).toEqual([])
  })
})
