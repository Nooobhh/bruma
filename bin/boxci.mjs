#!/usr/bin/env node
// boxci：在本机临时目录或指定的 InstaBox 机器上运行已提交的代码，按配置跑指定阶段，把结果和产物拿回来。
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { acquireLocalLock, LocalLockTimeout } from '../mac/cli/boxci-lock.mjs'
import { UsageError, configFile, evaluationCommand, loadConfig, parseResult, planSteps, renderRoom, renderScript, runsLocally, summarize } from '../mac/cli/boxci.mjs'

const HOME = process.env.BOXCI_HOME ?? join(homedir(), '.cache', 'boxci')
const REMOTE_ROOT = '/data/home/ci'
/** 结果里记“在本机跑的”用的名字。 */
const LOCAL = 'local'
const USAGE = `用法:
  boxci run <阶段>... [--config <文件>] [--box <机器|worker|local>] [--verbose]
  boxci status [--config <文件>]

在项目目录里运行。跑的是已提交的 HEAD，没提交的改动不会带上去。
阶段和命令写在 .bruma/project.yml 的 ci.stages（也兼容顶层 stages）。--config 可指定主仓的 .bruma/project.yml。结果和产物放在 ~/.cache/boxci/<项目>/<提交>/。
默认在本机临时目录跑。ci.box 指定机器后，只有整轮阶段都在 local 中才留在本机。
--box 覆盖配置（含 local）。worker 和 local 都代表本机。
退出码: 0 全部通过，1 有步骤失败，2 用法或配置有误，75 机器暂时不可用。`

class BoxError extends Error {}

function instabox(args, options = {}) {
  const result = spawnSync('instabox', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
  if (result.error) throw new BoxError(`运行 instabox 失败：${result.error.message}`)
  return result
}
function must(result, what) {
  if (result.status === 0) return result.stdout ?? ''
  const tail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().split('\n').slice(-3).join('\n')
  throw new BoxError(`${what}失败：${tail}`)
}
/** 在机器上执行一条命令；stdin 可以是字符串或已打开的文件描述符。 */
function remote(box, command, { timeout = 60, input, stdinFd } = {}) {
  const piped = input !== undefined || stdinFd !== undefined
  const args = ['exec', box, '--timeout', String(timeout), ...(piped ? ['--stdin'] : []), '--', command]
  return instabox(args, stdinFd !== undefined ? { stdio: [stdinFd, 'pipe', 'pipe'] } : { input })
}
function git(top, args) {
  const result = spawnSync('git', args, { cwd: top, encoding: 'utf8' })
  if (result.status !== 0) throw new UsageError(`git ${args.join(' ')} 失败：${(result.stderr ?? '').trim()}`)
  return result.stdout.trim()
}

function parseArgs(argv) {
  const options = { stages: [], verbose: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--verbose') options.verbose = true
    else if (arg === '--config' || arg === '--box') {
      if (!argv[i + 1]) throw new UsageError(`${arg} 后面要跟一个值`)
      options[arg.slice(2)] = argv[++i]
    } else if (arg.startsWith('-')) throw new UsageError(`不认识的参数 ${arg}`)
    else options.stages.push(arg)
  }
  return options
}

/** 当前目录所在的项目：仓库根目录、配置、项目名。 */
function project(options) {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' })
  if (top.status !== 0) throw new UsageError('要在一个 git 仓库里运行')
  const root = top.stdout.trim()
  const config = loadConfig(options.config ?? configFile(root), process.env.BRUMA_CONFIG_REVISION)
  // 项目名按主仓库的目录认：在 worktree 里跑也是同一个项目（同一份机器上的目录和缓存），不按 worktree 的目录名另算一个。
  const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).stdout.trim()
  return { root, config, name: config.name ?? basename(basename(common) === '.git' ? dirname(common) : root) }
}

/** 同一台机器一次只跑一轮：用锁文件排队，持锁的进程不在了就接管。 */
async function lock(box, waitMs = 60 * 60 * 1000) {
  mkdirSync(HOME, { recursive: true })
  const file = join(HOME, `${box}.lock`)
  const deadline = Date.now() + waitMs
  for (let told = false; ;) {
    try { writeFileSync(file, String(process.pid), { flag: 'wx' }); return () => rmSync(file, { force: true }) } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    const holder = Number(readFileSync(file, 'utf8'))
    let alive = false
    try { process.kill(holder, 0); alive = true } catch (error) { alive = error.code === 'EPERM' }
    if (!alive) { rmSync(file, { force: true }); continue }
    if (Date.now() > deadline) throw new BoxError(`等了太久，机器 ${box} 一直被进程 ${holder} 占着`)
    if (!told) { console.log(`机器 ${box} 正在跑另一轮（进程 ${holder}），排队等它结束`); told = true }
    await new Promise(resolve => setTimeout(resolve, 5000))
  }
}

/** 让机器进入运行状态，返回一个把它还原成原样的函数。 */
function wake(box) {
  const before = JSON.parse(must(instabox(['get', box, '--json']), `读取机器 ${box} 的状态`))
  if (before.state !== 'running') {
    console.log(`唤醒机器 ${box}`)
    must(instabox([before.state === 'stopped' ? 'start' : 'resume', box]), `唤醒机器 ${box}`)
  }
  // 原来是你手动暂停或停掉的才还原；它自己因空闲暂停的，留给它自己再暂停
  const back = before.state === 'stopped' ? 'stop' : before.state !== 'running' && before.desiredState === 'suspended' ? 'suspend' : undefined
  return () => {
    if (!back) return
    const result = instabox([back, box])
    console.log(result.status === 0 ? `机器 ${box} 已还原为${back === 'stop' ? '停止' : '暂停'}` : `注意：机器 ${box} 没能还原，请手动执行 instabox ${back} ${box}`)
  }
}

let snapshot
function pack(root, archive, format) {
  git(root, ['archive', `--format=${format}`, '-o', archive, snapshot])
  if (!workerDir) return
  // .gitattributes 的 export-ignore/export-subst 会让归档与 Git 树不同，核对实际送出的字节。
  const expected = JSON.parse(process.env.BRUMA_TEST_FILES ?? '[]')
  for (const [file, digest] of expected) {
    const read = spawnSync('tar', ['-xOf', archive, '--', file], { maxBuffer: 16 * 1024 * 1024 })
    if (read.status !== 0 || createHash('sha256').update(read.stdout).digest('hex') !== digest) throw new UsageError(`归档缺少评估测试或内容不符：${file}`)
  }
}

function upload(box, root, dir, script) {
  const temp = mkdtempSync(join(tmpdir(), 'boxci-'))
  try {
    const archive = join(temp, 'src.tgz')
    pack(root, archive, 'tar.gz')
    const fd = openSync(archive, 'r')
    try {
      must(remote(box, `mkdir -p ${dir} && rm -rf ${dir}/src && mkdir ${dir}/src && tar -xz -C ${dir}/src`, { timeout: 600, stdinFd: fd }), '上传代码')
    } finally { closeSync(fd) }
    must(remote(box, `cat > ${dir}/run.sh`, { input: script }), '上传运行脚本')
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

/** 跟着机器上后台任务的输出直到它结束。 */
function follow(box, jobId, steps, logFile, verbose) {
  const child = spawn('instabox', ['jobs', 'logs', box, jobId, '-f'], { stdio: ['ignore', 'pipe', 'pipe'] })
  return watch(child, steps, logFile, verbose, () => { console.log('收到中断，正在停掉机器上的任务'); instabox(['jobs', 'kill', box, jobId]) })
}
/** 跟着一个进程的输出直到它结束。日志全量写进文件；屏幕上默认只显示每一步的开始和结果。 */
function watch(child, steps, logFile, verbose, onInterrupt, drainGroup = false) {
  return new Promise(resolve => {
    const log = createWriteStream(logFile)
    let interrupted = false
    const interrupt = () => {
      if (interrupted) return
      interrupted = true
      onInterrupt()
    }
    process.once('SIGINT', interrupt)
    process.once('SIGTERM', interrupt)
    let rest = ''
    const show = line => {
      const mark = /^::boxci:: (start|end) (\S+) (\d+)(?: (\d+) (\d+))?$/.exec(line)
      const note = /^::boxci:: note (.*)$/.exec(line)
      if (note) { console.log(`  ${note[1]}`); return }
      if (!mark) { if (verbose) console.log(line); return }
      const [, kind, stage, index, code, seconds] = mark
      const step = steps.find(item => item.stage === stage && item.index === Number(index))
      if (kind === 'start') console.log(`▶ ${stage} ${index}/${steps.filter(item => item.stage === stage).length}: ${(step?.command ?? '').split('\n')[0].slice(0, 100)}`)
      else console.log(code === '0' ? `  通过，${seconds} 秒` : `  失败（退出码 ${code}），${seconds} 秒`)
    }
    const feed = chunk => {
      log.write(chunk)
      const lines = (rest + chunk).split('\n')
      rest = lines.pop()
      lines.forEach(show)
    }
    child.stdout.setEncoding('utf8').on('data', feed)
    child.stderr.setEncoding('utf8').on('data', feed)
    child.on('close', async () => {
      if (rest) show(rest)
      if (drainGroup) {
        for (;;) {
          try { process.kill(-child.pid, 0) } catch (error) {
            if (error.code === 'ESRCH') break
            throw error
          }
          await new Promise(resolve => setTimeout(resolve, 20))
        }
      }
      process.removeListener('SIGINT', interrupt)
      process.removeListener('SIGTERM', interrupt)
      log.end(resolve)
    })
  })
}

const sha256 = file => new Promise((resolve, reject) => {
  const hash = createHash('sha256')
  createReadStream(file).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')))
})

/** 把 $OUT 顶层的文件逐个拉回来并核对校验值。 */
async function collect(box, dir, runDir) {
  const listing = must(remote(box, `cd ${dir}/out && find . -maxdepth 1 -type f -printf '%f\\n' | sort | while IFS= read -r f; do sha256sum -- "$f"; done`), '列出产物')
  const artifacts = []
  for (const line of listing.split('\n').filter(Boolean)) {
    const expected = line.slice(0, 64), name = line.slice(66)
    const path = join(runDir, name)
    must(instabox(['pull', box, `${dir}/out/${name}`, path]), `拉回产物 ${name}`)
    if (await sha256(path) !== expected) throw new BoxError(`产物 ${name} 拉回后校验值对不上`)
    artifacts.push({ name, sha256: expected, bytes: statSync(path).size, path })
  }
  return artifacts
}

function report(result) {
  console.log(`\n${result.project} ${result.commit}（${result.version}）在${result.box === LOCAL ? '本机' : ` ${result.box} 上`}：${result.ok ? '全部通过' : '未通过'}`)
  for (const step of result.steps) {
    const state = step.status === 'ok' ? `通过 ${step.seconds} 秒` : step.status === 'failed' ? `失败（退出码 ${step.code}）${step.seconds} 秒` : '没跑到'
    console.log(`  ${step.stage} ${step.index}: ${state}`)
  }
  for (const artifact of result.artifacts) console.log(`  产物 ${artifact.path}（${(artifact.bytes / 1048576).toFixed(1)} MB，sha256 ${artifact.sha256.slice(0, 12)}）`)
  console.log(`  日志 ${result.log}`)
}

// Worker 传本次专用的空目录，不改变机器锁的位置，也不取可能属于其他轮次的 latest.json。
const workerDir = process.env.BRUMA_RUN_DIR
function runDirectory(name, commit) {
  if (workerDir) return workerDir
  const path = join(HOME, name, commit)
  rmSync(path, { recursive: true, force: true })
  mkdirSync(path, { recursive: true })
  return path
}

/** 记下结果、失败时显示日志最后一段、打印汇总。 */
function finish(result, runDir, verbose) {
  if (workerDir) result.head = snapshot
  writeFileSync(join(runDir, 'result.json'), JSON.stringify(result, null, 2) + '\n')
  if (!workerDir) writeFileSync(join(HOME, result.project, 'latest.json'), JSON.stringify(result, null, 2) + '\n')
  if (!result.ok && !verbose) {
    const tail = readFileSync(result.log, 'utf8').split('\n').filter(line => !line.startsWith('::boxci::')).slice(-40).join('\n')
    console.log(`\n—— 日志最后 40 行 ——\n${tail}`)
  }
  report(result)
  return result.ok ? 0 : 1
}

/**
 * 在本机跑：和机器上一样，把已提交的 HEAD 解到一个临时目录、用同一份生成的脚本跑，跑完删掉。
 * 不在你的工作目录里跑，没提交的改动、已有的 node_modules 都不会混进来。
 */
async function runLocal({ root, config, name, steps, commit, version, options }) {
  mkdirSync(HOME, { recursive: true })
  const release = await acquireLocalLock({ home: HOME, project: name, stages: [...new Set(options.stages)], source: workerDir ? 'worker' : 'cli',
    onWait: holder => console.log(`本机正由 ${holder?.source === 'worker' ? 'Bruma Worker' : '另一轮本机 boxci'} 运行项目 ${holder?.project ?? '未知'}（PID ${holder?.pid ?? '未知'}），正在排队等待`) })
  let work
  try {
    work = mkdtempSync(join(tmpdir(), `boxci-${name}-`))
    const runDir = runDirectory(name, commit)
    mkdirSync(join(work, 'src'))
    const startedAt = new Date().toISOString()
    console.log(`在本机跑 ${name} ${commit}（${[...new Set(options.stages)].join('、')} 是声明了在本机跑的阶段）`)
    pack(root, join(work, 'src.tar'), 'tar')
    const unpacked = spawnSync('tar', ['-x', '-f', join(work, 'src.tar'), '-C', join(work, 'src')], { encoding: 'utf8' })
    if (unpacked.status !== 0) throw new BoxError(`解开代码失败：${(unpacked.stderr ?? '').trim()}`)
    writeFileSync(join(work, 'run.sh'), renderScript({ dir: work, commit, version, env: config.env, steps }))
    const log = join(runDir, 'run.log')
    // 自成一个进程组：中断时连它起的命令一起结束。
    const { BRUMA_RUN_DIR, BRUMA_TEST_FILES, BRUMA_CONFIG_REVISION, ...env } = process.env
    const child = spawn('bash', [join(work, 'run.sh')], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    await watch(child, steps, log, options.verbose, () => {
      console.log('收到中断，正在停掉')
      try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
    }, true)
    const tsv = join(work, 'result.tsv')
    const summary = summarize(steps, parseResult(existsSync(tsv) ? readFileSync(tsv, 'utf8') : ''))
    const artifacts = []
    {
      const artifactFiles = []
      const walk = dir => {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const path = join(dir, entry.name)
          if (entry.isDirectory()) walk(path)
          else if (entry.isFile()) artifactFiles.push(path)
        }
      }
      walk(join(work, 'out'))
      for (const source of artifactFiles) {
        const name = source.slice(join(work, 'out').length + 1)
        const path = join(runDir, name)
        mkdirSync(join(path, '..'), { recursive: true })
        copyFileSync(source, path)
        artifacts.push({ name, sha256: await sha256(path), bytes: statSync(path).size, path })
      }
    }
    return finish({ project: name, box: LOCAL, commit, version, stages: [...new Set(options.stages)], ...summary, artifacts, log, startedAt, finishedAt: new Date().toISOString() }, runDir, options.verbose)
  } finally {
    if (work) rmSync(work, { recursive: true, force: true })
    release()
  }
}

async function run(options) {
  const { root, config, name } = project(options)
  const steps = planSteps(config, options.stages)
  if (workerDir && JSON.parse(process.env.BRUMA_TEST_FILES ?? '[]').length) {
    const last = steps.at(-1)
    last.command = evaluationCommand(last.command)
  }
  snapshot = git(root, ['rev-parse', 'HEAD'])
  const commit = git(root, ['rev-parse', '--short', snapshot])
  const version = git(root, ['describe', '--tags', '--always'])
  if (git(root, ['status', '--porcelain'])) console.log(`注意：工作区有没提交的改动，这一轮跑的是已提交的 ${commit}`)
  // 显式指定机器时，不沿用项目的 local 豁免。
  const target = options.box ? { box: options.box } : config
  if (runsLocally(target, options.stages)) {
    try { return await runLocal({ root, config, name, steps, commit, version, options }) }
    catch (error) {
      if (error instanceof LocalLockTimeout) throw new BoxError(error.message)
      throw error
    }
  }
  const box = target.box
  const dir = `${REMOTE_ROOT}/${name}`
  const unlock = await lock(box)
  let restore = () => {}
  try {
    restore = wake(box)
    const runDir = runDirectory(name, commit)
    const startedAt = new Date().toISOString()
    process.stdout.write(must(remote(box, 'bash -s', { timeout: 600, input: renderRoom({ dir, room: { root: REMOTE_ROOT } }) }), '腾地方').replace(/^::boxci:: note /gm, '  '))
    console.log(`上传 ${name} ${commit}`)
    upload(box, root, dir, renderScript({ dir, commit, version, env: config.env, steps, room: { root: REMOTE_ROOT } }))
    const job = JSON.parse(must(instabox(['exec', '--background', box, '--json', '--', `bash ${dir}/run.sh`]), '启动任务'))
    const log = join(runDir, 'run.log')
    await follow(box, job.jobId, steps, log, options.verbose)
    const summary = summarize(steps, parseResult(must(remote(box, `cat ${dir}/result.tsv`), '读取结果')))
    const artifacts = await collect(box, dir, runDir)
    return finish({ project: name, box, commit, version, stages: [...new Set(options.stages)], ...summary, artifacts, log, startedAt, finishedAt: new Date().toISOString() }, runDir, options.verbose)
  } finally {
    restore()
    unlock()
  }
}

function status(options) {
  const { name } = project(options)
  const file = join(HOME, name, 'latest.json')
  if (!existsSync(file)) { console.log(`${name} 还没有跑过`); return 0 }
  const result = JSON.parse(readFileSync(file, 'utf8'))
  report(result)
  console.log(`  结束于 ${result.finishedAt}`)
  return result.ok ? 0 : 1
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  if (!command || command === '-h' || command === '--help') { console.log(USAGE); return 0 }
  const options = parseArgs(rest)
  if (command === 'run') return run(options)
  if (command === 'status') return status(options)
  throw new UsageError(`不认识的命令 ${command}`)
}

main().then(code => { process.exitCode = code }, error => {
  if (error instanceof UsageError) { console.error(`boxci: ${error.message}\n\n${USAGE}`); process.exitCode = 2 }
  else if (error instanceof BoxError) { console.error(`boxci: ${error.message}`); process.exitCode = 75 }
  else { console.error(error); process.exitCode = 1 }
})
