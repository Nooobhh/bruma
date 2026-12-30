// 合入 SHA 是账本键，版本 SHA 才是实际发布目标。只有明确的非零退出码可以重试命令。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ciGit } from './ci-snapshot.mjs'
import { MAX_PUBLISHES, PUBLISH_STATUS, REPUBLISH_MS } from './evidence.ts'
import { cutRelease } from './version.ts'
import { runShell } from './shell.ts'
import { fingerprint } from './local-decision.mjs'

const verify = reason => ({ state: 'verify', reason })
const retry = reason => ({ state: 'retry', reason })
const exhausted = { state: 'failed', reason: '发布重试已用完' }
const versionStatus = 'bruma/version'
const key = task => fingerprint([task.key, task.branch, task.revision]).slice(0, 32)
const success = (publishedSha, liveVersion) => ({ state: 'success', reason: liveVersion ? '已核验目标版本' : '发布命令成功，未核验', publishedSha, verified: !!liveVersion, liveVersion })
const manual = publishedSha => ({ state: 'manual', reason: '发布命令退出码 3，还有一步需人工处理', publishedSha, verified: false })

export function resumeDelivery(task, project, evidence, fresh, now) {
  const { statuses, pull, result } = evidence
  const last = statuses.get(PUBLISH_STATUS), version = statuses.get(versionStatus)
  if (result?.state === 'cancelled') return result
  if (task.succeeded && project.config.cd.publish && last?.state !== 'success') return { state: 'success', reason: task.succeeded, pending: '等待发布记录可见' }
  if (task.sent && !last) return verify('已发出命令，等待发布记录可见')
  if (!last && !version && !pull && !fresh) return result ?? verify('历史直通不补发')
  if (task.environment !== 'default') return verify('未配置该发布目标')
  const [binding, sha, phase, count] = last?.description?.split(' ') ?? []
  if (last?.state === 'success') {
    if (binding !== key(task) || !/^[a-f0-9]{40}$/.test(sha)) return result ?? verify('旧发布记录未核实')
    return success(sha, phase === '已核验' ? last.description.split(' ')[4] : undefined)
  }
  if (last && (binding !== key(task) || !/^[a-f0-9]{40}$/.test(sha))) return verify('旧发布结果或配置无法核实，禁止重发')
  const attempt = Number(count)
  if (task.sent && (sha !== task.sent.sha || attempt < task.sent.attempt)) return verify('尚未读到本轮发布结果，禁止按旧记录重发')
  if (phase === '需人工') return manual(sha)
  if (last?.state === 'failure' && phase === '命令失败' && Number.isInteger(attempt) && attempt > 0) {
    if (attempt >= MAX_PUBLISHES) return exhausted
    if (!Number.isFinite(Date.parse(last.created_at)) || now - Date.parse(last.created_at) < REPUBLISH_MS) return retry('等待发布重试')
    evidence.attempt = attempt + 1
  } else if (last) {
    if (!project.config.cd.health) return verify('发布结果不明，无核验能力，禁止重发')
    evidence.onlyCheck = true
  }
  if (version?.state === 'success') {
    const [stamp, target] = version.description.split(' ')
    if (stamp !== key(task) || !/^[a-f0-9]{40}$/.test(target) || (last && target !== sha)) return verify('版本目标或配置不符')
    if (!project.config.cd.publish) return { state: 'success', reason: '已完成版本步骤', versionSha: target }
    evidence.target = target
  } else if (last) return verify('缺少版本记录，禁止重发')
}

async function checkout(ctx, sha, use) {
  const { task, project, git = ciGit } = ctx
  await ctx.guard()
  const url = (await git(project.path, ['remote', 'get-url', 'origin'])).trim()
  const root = mkdtempSync(join(tmpdir(), 'bruma-cd-'))
  try {
    const run = args => git(root, args)
    await run(['init', '-q'])
    await run(['remote', 'add', 'origin', url])
    await run(['fetch', '-q', '--no-tags', 'origin', `refs/heads/${task.branch}`])
    await run(['merge-base', '--is-ancestor', sha, 'FETCH_HEAD'])
    await run(['checkout', '--detach', '-q', sha])
    return await use(root, run)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

async function probe(ctx, target, cwd) {
  const { project, shell = runShell, cd } = ctx
  await ctx.guard()
  const result = await shell(project.config.cd.health, { cwd, timeoutMs: 60_000 })
  if (result.code !== 0) return
  let version
  try { version = JSON.parse(result.output.split('\n').reverse().find(line => line.trim().startsWith('{'))).version } catch { return }
  if (typeof version !== 'string' || !/^[\w./-]{1,100}$/.test(version)) return
  if (version === target) return target
  const { status, commits } = await cd.compare(target, version)
  if (status === 'identical') return target
  if (status === 'ahead') {
    const sha = commits?.at(-1)?.sha ?? version
    if (/^[0-9a-f]{40}$/.test(sha)) return sha
  }
  if (status === 'behind') return false
}

export function publicationSteps({ task, project, evidence }, step, authorize) {
  const config = project.config.cd, attempt = evidence.attempt ?? 1
  let target = evidence.target
  const record = (ctx, state, phase, context = PUBLISH_STATUS, live = '') => ctx.write(() => ctx.cd.status({ context, state,
    description: `${key(task)} ${target} ${phase} ${attempt}${live && ` ${live}`}` }), `${context} ${phase}`)
  const version = async ctx => {
    const blocked = await authorize(ctx)
    if (blocked) return blocked
    const { git = ciGit, shell = runShell } = ctx
    const blockedAtPush = await checkout(ctx, task.merge, async (cwd, run) => {
      if ((await run(['remote', 'get-url', '--push', '--all', 'origin'])).trim() !== (await run(['remote', 'get-url', 'origin'])).trim()) throw Error('版本推送地址不一致')
      const bump = config.version && (async version => {
        await ctx.guard()
        const result = await shell(config.version, { cwd, env: { BRUMA_VERSION: version }, timeoutMs: 5 * 60_000 })
        if (result.code !== 0) throw Error('版本命令失败')
      })
      const cut = await cutRelease(async args => {
        if (args[2] !== 'push') return git(cwd, args)
        const changed = await authorize(ctx, (await run(['rev-parse', 'HEAD'])).trim(), true)
        if (changed) throw Object.assign(Error(changed.reason), { result: changed })
        return ctx.write(() => git(cwd, args), '版本推送')
      }, cwd, task.branch, task.merge, bump)
      target = cut?.commit ?? task.merge
      ctx.versioned(target)
      if (!cut) return
      await ctx.guard()
      const tag = `v${cut.version}`
      for await (const release of ctx.cd.releases()) if (release.tag_name === tag) return authorize(ctx, target)
      // 冷启动时临时库没有上次推送的 tag；先核它确实指向本次目标，不能让 API 凭空创建 tag。
      await run(['fetch', '-q', '--no-tags', 'origin', `refs/tags/${tag}:refs/tags/${tag}`])
      if ((await run(['rev-parse', 'FETCH_HEAD^{commit}'])).trim() !== target) return verify('版本 tag 指向其他提交')
      const notes = (await run(['for-each-ref', '--format=%(contents)', `refs/tags/${tag}`])).trim()
      const changed = await authorize(ctx, target)
      if (changed) return changed
      await ctx.write(() => ctx.cd.release(tag, notes), 'GitHub Release')
    })
    if (blockedAtPush) return blockedAtPush
    await record(ctx, 'success', '版本', versionStatus)
  }
  const verified = async (ctx, live) => {
    await record(ctx, 'success', '已核验', PUBLISH_STATUS, live)
    return { ...success(target, live), finished: true }
  }
  const publish = async ctx => {
    const blocked = await authorize(ctx, target)
    if (blocked) return blocked
    if (config.health) {
      const live = await checkout(ctx, target, cwd => probe(ctx, target, cwd))
      if (live) return verified(ctx, live)
      if (live === undefined) return verify('发布前目标版本不明，未发布')
    }
    const result = await checkout(ctx, target, async cwd => {
      await record(ctx, 'pending', '准备发布')
      const latest = await ctx.cd.statusesOf(task.merge)
      const intent = latest.get(PUBLISH_STATUS)
      if (intent?.state !== 'pending' || intent.description !== `${key(task)} ${target} 准备发布 ${attempt}`) return verify('发布意图未核实')
      const changed = await authorize({ ...ctx, evidence: { ...evidence, statuses: latest } }, target)
      if (changed) return changed
      return ctx.write(() => {
        ctx.sending(target, attempt)
        return (ctx.shell ?? runShell)(config.publish, { cwd, env: { BRUMA_COMMIT: target }, timeoutMs: 45 * 60_000 })
      })
    })
    if (result.state) return result
    if (!Number.isInteger(result.code)) return verify('发布命令结果未知，等待核验')
    if (result.code === 3) {
      await record(ctx, 'pending', '需人工')
      return manual(target)
    }
    if (result.code !== 0) {
      await record(ctx, 'failure', '命令失败')
      return attempt >= MAX_PUBLISHES ? exhausted : retry('命令失败，等待重试')
    }
    await record(ctx, config.health ? 'pending' : 'success', config.health ? '命令成功' : '命令成功，未核验')
    return success(target)
  }
  const check = ctx => checkout(ctx, target, async cwd => {
    // 已经发出的命令只核对；等候期间每轮仍过总闸和目标检查，不阻塞到下一次扫描。
    const deadline = Date.now() + config.wait * 1000
    do {
      const live = await probe(ctx, target, cwd)
      if (live) return verified(ctx, live)
      const left = deadline - Date.now()
      if (left < 5000) break
      await new Promise(resolve => setTimeout(resolve, 5000))
    } while (Date.now() <= deadline)
    return { ...verify('线上版本未核实，只核对，不重发'), publishedSha: target, verified: false }
  })
  return {
    version: !target && step(version),
    publish: !evidence.onlyCheck && config.publish && step(publish),
    verify: config.publish && config.health && step(check),
  }
}
