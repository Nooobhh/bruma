/**
 * `bruma ship`：改动都提交好之后跑它（用户说“提交”时）。它按默认分支上的规则算这次改动走哪条路，然后照着走：
 *   免检（只改文档）  → 直接合入默认分支
 *   直通（小改动）    → 合成一个提交、跟上最新的默认分支、跑项目的检查，过了才合入默认分支；要上线的由执行方接着发布、核对
 *   完整流程          → 推自己的分支，当场开 PR（说明由 `--body-file` 给；已经有草稿 PR 的转成正式），交给交付（检查、审查、合并、发布）
 * 会话干活期间不开 PR：PR 只在提交的这一刻、而且只有要走完整流程时才有。
 * 合入后在那个提交上记两笔状态：检查通过、走的哪条路。执行方认这笔记录：有它的不算绕过交付，直通的由它接着发布。
 */
import { readFileSync } from 'node:fs'
import { FULL_LABEL, LANE_NAME, LANE_STATUS, codeSize, laneOf, parseNumstat, type Lane } from '../executor/lanes.ts'
import { CHECK_STATUS } from '../executor/evidence.ts'
import { DeliveryError, deliveryFrom, type DeliveryConfig } from '../executor/delivery-config.ts'
import { PROJECT_FILE, ProjectError, parseProjectFile, type ProjectFile } from '../executor/project.ts'
import { parseWorktrees } from '../executor/cleanup.ts'
import { TITLE_HINT, titleProblem } from '../hooks/guard.mjs'
import { MARKER, findWords, readWords, wordsFile } from '../hooks/private-words.mjs'

export { FULL_LABEL, LANE_STATUS }

/**
 * 代码改动（不算测试和文档）超过这么多行，ship 先停下让拆：审查一次看不全，1000 行以上的 PR 平均审 2.75 轮、12 个里只有 1 个一轮过（11 月复盘）。
 * 拆不开的带 `--big "<理由>"` 放过，理由写进 PR 说明给审查看。
 */
export const BIG_LINES = 800

export class ShipError extends Error {}
export interface ShipIO {
  /** 在仓库里跑 git，返回标准输出；失败抛错。`cwd` 给了就在那个目录里跑（清掉自己所在的 worktree 之后，原来的目录就没了）。 */
  git(args: string[], cwd?: string): Promise<string>
  gh(args: string[]): Promise<string>
  /** 跑项目的检查（`boxci run <阶段>...`），输出直接给人看；返回退出码。 */
  check(stages: string[]): Promise<number>
  say(line: string): void
  /** 把一个目录挪进废纸篓（清掉合入后的 worktree 用；里面被忽略的文件删了找不回来，所以不直接删）。 */
  discard(path: string): Promise<void>
}
export interface ShipOptions {
  full?: boolean; dry?: boolean; message?: string
  /** 走完整流程时 PR 的说明（文件的绝对路径；审查拿它当验收标准）和标题（不给就用第一个提交的标题）。 */
  bodyFile?: string; title?: string
  /** 代码改动超过 `BIG_LINES` 也照常提交：为什么拆不开。 */
  big?: string
}
export type Shipped =
  | { kind: 'dry'; lane: Lane }
  | { kind: 'landed'; lane: Lane; repo: string; branch: string; commit: string; base: string; publishes: boolean; /** 合入后顺手清了什么（分支、worktree）。 */ cleaned?: string }
  | { kind: 'handed'; lane: Lane; repo: string; branch: string; url: string; /** PR 是这次当场开的（不是把原有的草稿转正式）。 */ opened?: boolean }
  /** 完整流程、没给说明（还没有 PR，或者大改动要把放行理由写进说明）：写好说明带上 `--body-file` 再跑一次。 */
  | { kind: 'needs-pr'; lane: Lane; branch: string }
  /** 代码改动超过 `BIG_LINES`、没说为什么拆不开：先拆，或带上 `--big` 再跑。什么都没推。 */
  | { kind: 'big'; lane: Lane; lines: number }

const quiet = (promise: Promise<string>) => promise.then(text => text.trim(), () => '')

/** 独立常驻实例的入口。PR 和合入提交分别占位，只有显式配置的能力才交给步骤。 */
export function shipPlan<T>(kind: string, ci: Pick<DeliveryConfig, 'check' | 'evaluate'> | undefined, run: T,
  cd?: { merge: T; version?: T; publish?: T; verify?: T }) {
  const steps: { name: string; capability: 'ci' | 'cd'; run: T }[] = []
  if (kind === 'pr') {
    if (ci && !ci.check.length) return steps
    if (ci) steps.push({ name: ci.evaluate ? '检查合并结果并对照评估' : '检查合并结果', capability: 'ci', run })
    if (cd) steps.push({ name: '合并', capability: 'cd', run: cd.merge })
  } else if (kind === 'publish' && cd) {
    if (cd.version) steps.push({ name: '版本', capability: 'cd', run: cd.version })
    if (cd.publish) steps.push({ name: '发布', capability: 'cd', run: cd.publish })
    if (cd.verify) steps.push({ name: '核对', capability: 'cd', run: cd.verify })
  }
  return steps
}

/** 自动、手动的检查都只认实际跑过的那个 HEAD。 */
export async function shipCheck<T>(commit: string, head: () => Promise<string>, check: () => Promise<T>): Promise<T> {
  const result = await check()
  if ((await head()).trim() !== commit) throw new ShipError(`检查期间这个工作区多了提交（别的会话在这里提交了？），测的不一定是要合入的 ${commit.slice(0, 7)}，请确认后重试`)
  return result
}

/** PR 交给交付时说的话。PR 是 ship 在子进程里开的，桌面应用看不到，不会自动挂到会话上；
 * 在 Claude Code 里（CLAUDECODE=1）让 agent 在回复里用 <pr-created> 写出链接，应用认这个标记。 */
export function handedNotice(url: string, opened: boolean | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const line = `PR 已${opened ? '开出' : '转成正式'}，交付接手（检查、审查、合并、发布）：${url}`
  return env.CLAUDECODE === '1' ? `${line}\n在给用户的回复里原样写上 <pr-created>${url}</pr-created>，桌面应用会把这个 PR 挂到当前会话上。` : line
}

/**
 * 直接合入之后把这条分支清掉：GitHub 上推过的删掉；在主目录里就切回默认分支并跟上、删本机分支；
 * 在一个 worktree 里就把 worktree 挪进废纸篓（主目录正停在默认分支上、又干净的话顺手跟上）。清不成不算失败，改动已经合入了。
 */
async function tidy(io: ShipIO, branch: string, base: string): Promise<string | undefined> {
  try {
    await quiet(io.git(['push', '-q', 'origin', '--delete', branch]))
    const trees = parseWorktrees(await io.git(['worktree', 'list', '--porcelain']))
    const main = trees[0]!.path, here = (await io.git(['rev-parse', '--show-toplevel'])).trim()
    if (here === main) {
      await io.git(['switch', '-q', base])
      await quiet(io.git(['merge', '-q', '--ff-only', `origin/${base}`]))
      await io.git(['branch', '-q', '-D', branch])
      return `已切回 ${base}，分支 ${branch} 删掉了`
    }
    const mainOnBase = trees[0]!.branch === base && !(await quiet(io.git(['-C', main, 'status', '--porcelain'])))
    await quiet(io.git(['-C', main, ...(mainOnBase ? ['merge', '-q', '--ff-only', `origin/${base}`] : ['fetch', '-q', 'origin', `${base}:${base}`])]))
    // 先让这个 worktree 放开分支才删得掉它；挪走 worktree 放最后：之后这个目录就没了。
    await io.git(['checkout', '-q', '--detach'])
    await io.git(['-C', main, 'branch', '-q', '-D', branch])
    await io.discard(here)
    await quiet(io.git(['worktree', 'prune'], main))
    return `分支 ${branch} 删掉了，这个 worktree（${here}）挪进了废纸篓，回到 ${main} 接着做`
  } catch { return undefined }
}

/**
 * 仓库装了推送前查私有词（`bruma hooks install` 只装在 GitHub 上公开的仓库）：提交由 pre-push 查，PR 的标题和说明不经 git 推送，
 * 开 PR 前用同一份词表查一遍；有词就什么都不推、不开。
 */
async function checkPrText(io: ShipIO, options: ShipOptions): Promise<void> {
  const hook = (await io.git(['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push'])).trim()
  let script = ''
  try { script = readFileSync(hook, 'utf8') } catch {}
  if (!script.includes(MARKER)) return
  const words = readWords()
  if (!words) throw new ShipError(`这个仓库在 GitHub 上是公开的，开 PR 前要查私有词，但词表 ${wordsFile()} 不见了：把词表放回去再跑 bruma ship`)
  const hits = [options.title, options.bodyFile && readFileSync(options.bodyFile, 'utf8'), options.big].flatMap(text => findWords(words, text))
  if (hits.length) throw new ShipError([`这个仓库在 GitHub 上是公开的，PR 的标题或说明里有私有词（词表 ${wordsFile()}），什么都没推、没开 PR：`,
    ...hits.slice(0, 20).map(hit => `  “${hit.word}”  ${[...hit.line].slice(0, 100).join('')}`), '改掉再跑 bruma ship'].join('\n'))
}

export async function ship(io: ShipIO, options: ShipOptions = {}): Promise<Shipped> {
  if (await io.git(['status', '--porcelain']).then(text => text.trim())) throw new ShipError('工作区有没提交的改动：先提交（ship 只管已经提交的）')
  const base = (await quiet(io.git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']))).replace(/^origin\//, '') || 'main'
  const branch = await quiet(io.git(['symbolic-ref', '--short', 'HEAD']))
  if (!branch) throw new ShipError('现在不在任何分支上（分离 HEAD），先切到你的分支')
  const repo = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(await quiet(io.git(['remote', 'get-url', 'origin'])))?.[1]
  if (!repo) throw new ShipError('origin 不是 GitHub 上的仓库')

  for (let attempt = 1; ; attempt++) {
    await io.git(['fetch', '-q', 'origin', base])
    const source = await quiet(io.git(['show', `origin/${base}:${PROJECT_FILE}`]))
    if (!source) throw new ShipError(`${base} 上还没有 ${PROJECT_FILE}：这个项目没接入交付，不用 bruma ship：照没接交付的规矩自己合并（小改直接合并，大改先问用户）；接不接交付由用户定`)
    let project: ProjectFile, delivery: DeliveryConfig
    try {
      project = parseProjectFile(source)
      if (!project.delivery) throw new ShipError(`${base} 上的 ${PROJECT_FILE} 没有启用自动交付：可以手动合并 PR；boxci 仍可按 stages 配置独立运行`)
      delivery = deliveryFrom(PROJECT_FILE, source)
    } catch (error) {
      if (error instanceof ShipError) throw error
      if (error instanceof ProjectError || error instanceof DeliveryError) throw new ShipError(`${base} 上的项目配置有误：${error.message}`)
      throw error
    }
    if (!Number(await io.git(['rev-list', '--count', `origin/${base}..HEAD`]))) throw new ShipError(`没有要提交的改动：${branch} 上没有 ${base} 还没有的提交`)
    // 三个点：只算这条分支自己的改动，不算 base 后来多出来的。
    // -z：路径原样给出（不带的话中文路径会被转义，和规则对不上）；--no-renames：重命名算删旧加新两条，两头的路径都在。
    const changes = parseNumstat(await io.git(['diff', '--numstat', '--no-renames', '-z', `origin/${base}...HEAD`]))
    const computed = laneOf(project.lanes, changes)
    const lane: Lane = options.full && computed.lane !== 'full' ? { ...computed, lane: 'full', reason: `你点名走完整流程（按规则是${LANE_NAME[computed.lane]}：${computed.reason}）` } : computed
    if (attempt === 1) io.say(`这次改动走${LANE_NAME[lane.lane]}：${lane.reason}`)
    // 碰了关键路径的，laneOf 不数行数：这里按同一个口径另算。
    const { lines } = codeSize(project.lanes, changes)
    if (lane.lane === 'full' && lines > BIG_LINES && !options.big) return { kind: 'big', lane, lines }
    if (options.dry) return { kind: 'dry', lane }
    /** PR 说明：大改动带上为什么拆不开，审查拿说明当验收标准，看得到。 */
    const body = () => options.big && lines > BIG_LINES
      ? ['--body', `${readFileSync(options.bodyFile!, 'utf8').trimEnd()}\n\n---\n改动较大（${lines} 行代码，不算测试和文档），没拆开的理由：${options.big}\n`]
      : ['--body-file', options.bodyFile!]

    if (lane.lane === 'full') {
      if (branch === base) throw new ShipError(`这次改动要走完整流程，但提交在 ${base} 上：先开分支（git switch -c <分支名>），再跑 bruma ship`)
      await checkPrText(io, options)
      await io.git(['push', '-q', '-u', 'origin', branch])
      const found = await quiet(io.gh(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'number,isDraft,url,title']))
      const pr = (found ? JSON.parse(found) as { number: number; isDraft: boolean; url: string; title?: string }[] : [])[0]
      // PR 按标题压成一个提交合进默认分支：标题照提交的规矩写。
      const title = options.title ?? pr?.title ?? (await io.git(['log', '--reverse', '--no-merges', '--format=%s', `origin/${base}..HEAD`])).split('\n')[0]!
      const problem = titleProblem(title)
      if (problem) throw new ShipError(`PR 标题“${title}”${problem}（合并时它就是进 ${base} 的提交标题）。${TITLE_HINT}：加 --title "<英文标题>" 再跑 bruma ship`)
      // 大改动的放行理由要接在说明后面，已经有 PR 的也一样：没给说明就先要说明。
      if ((!pr || (options.big && lines > BIG_LINES)) && !options.bodyFile) return { kind: 'needs-pr', lane, branch }
      if (options.full) await quiet(io.gh(['label', 'create', FULL_LABEL, '--repo', repo, '--color', '5319e7', '--description', '点名走完整流程：小改动也照常审查']))
      if (!pr) {
        // 标签在开的那一下就带上：开出来就是正式 PR，执行方随时会来看。
        const url = (await io.gh(['pr', 'create', '--repo', repo, '--base', base, '--head', branch, '--title', title, ...body(), ...(options.full ? ['--label', FULL_LABEL] : [])])).trim().split('\n').at(-1)!
        return { kind: 'handed', lane, repo, branch, url, opened: true }
      }
      if (options.bodyFile || options.title) await io.gh(['pr', 'edit', String(pr.number), '--repo', repo, ...(options.bodyFile ? body() : []), ...(options.title ? ['--title', options.title] : [])])
      if (options.full) await io.gh(['pr', 'edit', String(pr.number), '--repo', repo, '--add-label', FULL_LABEL])
      if (pr.isDraft) await io.gh(['pr', 'ready', String(pr.number), '--repo', repo])
      return { kind: 'handed', lane, repo, branch, url: pr.url }
    }

    // 免检、直通：直接合入。先跟上最新的 base，合成一个提交（和 PR 的 squash 一样，一次合入一个提交，执行方按这一个提交核对）。
    // 跟上用合并、不用 rebase：分支里要是有合并提交（比如解过冲突），rebase 会把只记在合并提交里的改动丢掉。
    const commits = (await io.git(['log', '--reverse', '--no-merges', '--format=%H', `origin/${base}..HEAD`])).trim().split('\n').filter(Boolean)
    const subjects = (await io.git(['log', '--reverse', '--no-merges', '--format=- %s', `origin/${base}..HEAD`])).trim().split('\n').slice(1).join('\n')
    const first = (await io.git(['log', '-1', '--format=%B', commits[0] ?? 'HEAD'])).trim()
    const title = (options.message ?? first).split('\n')[0]!.trim()
    const problem = titleProblem(title)
    if (problem) throw new ShipError(`合入 ${base} 的提交标题“${title}”${problem}。${TITLE_HINT}：加 --message "<英文标题>" 再跑 bruma ship，或者改写分支上第一个提交的标题`)
    const behind = Number(await io.git(['rev-list', '--count', `HEAD..origin/${base}`])) > 0
    if (behind) {
      try { await io.git(['merge', '-q', '--no-edit', `origin/${base}`]) }
      catch { await quiet(io.git(['merge', '--abort'])); throw new ShipError(`和最新的 ${base} 有冲突：先把 origin/${base} 合进来解决冲突，再跑 bruma ship`) }
    }
    if (behind || options.message || Number(await io.git(['rev-list', '--count', `origin/${base}..HEAD`])) > 1) {
      await io.git(['reset', '-q', '--soft', `origin/${base}`])
      await io.git(['commit', '-q', '-m', options.message ?? (subjects ? `${first}\n\n${subjects}` : first)])
    }
    const commit = (await io.git(['rev-parse', 'HEAD'])).trim()
    const checked = lane.lane === 'direct' && delivery.check.length > 0
    if (checked) {
      io.say(`跑检查：boxci run ${delivery.check.join(' ')}`)
      const code = await shipCheck(commit, () => io.git(['rev-parse', 'HEAD']), () => io.check(delivery.check))
      if (code !== 0) throw new ShipError(`检查没过（退出码 ${code}），没有合入 ${base}：修好提交后再跑 bruma ship`)
    }
    // 推的是检查过的那个提交，不是 HEAD：检查的工夫别的会话可能往这个工作区里加了提交。
    try { await io.git(['push', '-q', 'origin', `${commit}:refs/heads/${base}`]) }
    catch (error) {
      // 检查的工夫 base 又动了：跟上再来一遍（检查也重跑，测的要是合入的那个结果）。
      if (attempt >= 3) throw new ShipError(`${base} 一直在变，推了 3 次都没推上：${error instanceof Error ? error.message.slice(0, 200) : error}`)
      io.say(`${base} 在这期间有新提交，跟上后重来`)
      continue
    }
    // 记录写在已经合入的提交上：写不上就多试两次；还不行要说清楚，不然执行方会把它当绕过、也不会发布。
    const status = async (context: string, description: string) => {
      const args = ['api', `repos/${repo}/statuses/${commit}`, '-f', 'state=success', '-f', `context=${context}`, '-f', `description=${[...description].slice(0, 140).join('')}`]
      for (let tries = 1; ; tries++) {
        try { await io.gh(args); return }
        catch (error) {
          if (tries >= 3) throw new ShipError(`已经合入 ${base}（${commit.slice(0, 7)}），但“${context}”这笔记录没写上：${error instanceof Error ? error.message.slice(0, 200) : error}。`
            + `执行方会把它当成没走流程的提交告诉用户，也不会单独发布；补记：gh ${args.join(' ')}`)
        }
      }
    }
    if (checked) await status(CHECK_STATUS, `boxci ${delivery.check.join(' ')} 通过（bruma ship）`)
    await status(LANE_STATUS, `${LANE_NAME[lane.lane]}：${lane.reason}`)
    const cleaned = branch === base ? undefined : await tidy(io, branch, base)
    return { kind: 'landed', lane, repo, branch, commit, base, publishes: lane.lane === 'direct' && !!delivery.publish, ...(cleaned ? { cleaned } : {}) }
  }
}
