// 独立执行方不依赖中台。菜单、安装核验、CLI 都读设置旁边这份原子替换的心跳。
import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, watch, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cicd, configHint, discoverLocal, inspectProject } from './local-projects.mjs'
import { workerShip } from './cd-plan.mjs'
import { decisionsFile } from './local-decision.mjs'
import { scheduling, taskScheduler } from './task-scheduler.mjs'
import { serveWorker } from '../cli/worker-ipc.mjs'
import { changeProject, confirmProject, setWorkerEnabled } from '../cli/worker.mjs'

const fileOf = path => join(dirname(path), 'worker-health.json')
const interval = 5_000

export function localHealth(path, settings) {
  const offline = { mode: 'standalone', online: false }
  try {
    const state = JSON.parse(readFileSync(fileOf(path), 'utf8'))
    if (state.worker !== settings.worker || state.host !== settings.host || state.repo !== settings.repo ||
        !state.instance || !state.generation || !Number.isSafeInteger(state.pid) || state.pid <= 0 ||
        !['scanning', 'ready', 'error'].includes(state.scan?.status) || typeof state.cicd?.runnable !== 'boolean' || !Number.isSafeInteger(state.heartbeat)) return offline
    const age = Date.now() - state.heartbeat
    // 存活性和批次身份分开：过期不在线，但旧批次恢复心跳不能算重载成功。
    if (!(age >= 0 && age <= 3 * interval)) return { ...offline, generation: state.generation, error: '心跳过期' }
    process.kill(state.pid, 0)
    return { ...state, mode: 'standalone', online: true }
  } catch { return offline }
}

// 进程实例和在途表跨热换不变，加载批次只在成功启动时更新。
export function standalone(path, settings, version, instance, { shared = scheduling(), modelEnv, gh, ...io } = {}) {
  const { repo, worker, host } = settings
  const file = fileOf(path), temp = `${file}.${process.pid}`
  const generation = randomUUID()
  const identity = { repo, worker, host, pid: process.pid, parent: process.ppid, instance, version: version ?? null }
  let scheduler
  return {
    shared,
    ship: (project, target) => scheduler.ship(project, target),
    shipPull: (project, number) => scheduler.shipPull(project, number),
  retryPull: (project, number) => scheduler.retryPull(project, number),
  retry: (project, key) => scheduler.retry(project, key),
    decide: (project, key, id, choice) => scheduler.decide(project, key, id, choice),
    start() {
      let stopped = false, next, busy = false, again = false, pending
      let scan = { status: 'scanning', lastScan: null, error: null }
      // 窗口复用常驻扫描结果，刷新时只读内存里的项目和任务。
      let discovery = { projects: [], problems: [] }
      const beat = () => {
        if (stopped) return
        writeFileSync(temp, JSON.stringify({ ...identity, generation, heartbeat: Date.now(), scan, cicd: cicd(path), ...scheduler.status() }), { mode: 0o600 })
        renameSync(temp, file)
      }
      scheduler = taskScheduler(path, settings, { ship: workerShip(settings, { settingsPath: path, modelEnv, decisionsPath: decisionsFile(path) }), ...io, shared, changed() {
        if (!pending && !stopped) pending = setImmediate(() => { pending = undefined; beat() })
      } })
      const closeWorker = serveWorker(generation, async request => {
        if (request?.action === 'dashboard') {
          return { ...discovery, cicd: cicd(path), scan, tasks: scheduler.status().tasks }
        }
        if (request?.action === 'set-cicd' && typeof request.enabled === 'boolean') {
          setWorkerEnabled(request.enabled, path)
          beat()
          return {}
        }
        if (request?.action === 'inspect-project' && typeof request.path === 'string') {
          return { project: await inspectProject(settings, request.path, path) }
        }
        if (request?.action === 'confirm-project' && typeof request.path === 'string') {
          const project = await confirmProject(settings, request.path, { settingsPath: path, revision: request.revision, repo: request.repo,
            gh, confirmExternalOwner: request.confirmExternalOwner === true })
          void refresh()
          return { project }
        }
        if (request?.action === 'register-project' && typeof request.path === 'string' &&
            ['none', 'full', 'ci', 'cd', 'unregister'].includes(request.integration)) {
          const action = request.integration === 'unregister' ? 'unregister' : 'register'
          const project = await changeProject(settings, action, request.path, {
            description: request.description, integration: request.integration, check: request.check,
            publish: request.publish, draft: request.draft === true, settingsPath: path,
            gh, confirmExternalOwner: request.confirmExternalOwner === true,
          })
          void refresh()
          return { project }
        }
        if (request?.action === 'decide' && typeof request.id === 'string' && ['approve', 'reject'].includes(request.choice)) {
          const match = scheduler.status().tasks.find(item =>
            item.state === 'manual' && item.decision?.id === request.id &&
            (!request.repo || item.repo === String(request.repo).toLowerCase()) &&
            (!request.key || item.key === request.key))
          if (!match) throw Error('找不到对应的待裁决任务或目标已变化')
          const { projects } = await discoverLocal(settings, { settingsPath: path })
          const project = projects.find(item => item.repo === match.repo && item.registered)
          if (!project) throw Error('项目未登记或配置无效，请先查看 bruma project list')
          return { task: await scheduler.decide(project, match.key, request.id, request.choice).done }
        }
        if (!['ship', 'retry', 'backfill'].includes(request?.action) || typeof request.repo !== 'string') throw Error('Worker 请求无效')
        const repo = request.repo.toLowerCase()
        const { projects } = await discoverLocal(settings, { settingsPath: path })
        const project = projects.find(item => item.repo === repo && item.registered)
        if (!project) throw Error('项目未登记或配置无效，请先查看 bruma project list')
        if (configHint(project)) throw Error(configHint(project))
        if (!project.ci && !project.cd) throw Error('项目仅登记，未启用 CI/CD')
        if (request.action === 'backfill') {
          if (!project.cd) throw Error('项目未启用 CD')
          if (typeof request.key !== 'string' || typeof request.binding !== 'string' || request.number !== undefined) throw Error('缺少明确的补发目标')
          const handle = await scheduler.backfill(project, request.key, request.binding)
          return request.wait === false ? await handle.queued : { task: await handle.done }
        }
        if (request.action === 'retry' && request.number === undefined && typeof request.key === 'string') {
          const match = scheduler.status().tasks.find(task => task.repo === repo && task.key === request.key)
          if (!match) throw Error('找不到可重试的当前任务')
          const handle = scheduler.retry(project, request.key)
          return request.wait === false ? await handle.queued : { task: await handle.done }
        }
        if (request.number !== undefined) {
          if (!Number.isSafeInteger(request.number) || request.number <= 0) throw Error('PR 编号无效')
          const handle = request.action === 'retry' ? scheduler.retryPull(project, request.number) : scheduler.shipPull(project, request.number)
          return request.wait === false ? await handle.queued : { task: await handle.done }
        }
        if (typeof request.key !== 'string') throw Error('Worker 请求无效')
        const target = scheduler.status().tasks.find(task => task.repo === repo && task.key === request.key)
        if (!target) throw Error('没有发现这个当前任务，请查看常驻任务状态')
        return { task: await scheduler.ship(project, target).done }
      })
      const refresh = async () => {
        if (stopped) return
        if (busy) { again = true; return }
        clearTimeout(next)
        busy = true
        scan.status = 'scanning'
        try {
          const { projects, problems } = await discoverLocal(settings, { settingsPath: path })
          if (stopped) return
          discovery = { projects, problems }
          problems.push(...await scheduler.scan(projects.filter(p => p.configState === 'approved')))
          scan = { status: problems.length ? 'error' : 'ready', lastScan: Date.now(), registered: projects.filter(p => p.registered).length,
            problems: problems.length, error: problems.length ? `${problems[0].path}：${problems[0].error}` : null }
        } catch (error) {
          discovery = { projects: discovery.projects, problems: [{ error: error.message }] }
          scan = { status: 'error', lastScan: Date.now(), error: error.message }
        }
        if (stopped) return
        busy = false
        beat()
        next = setTimeout(refresh, again ? 0 : settings.scanMs ?? 90_000)
        again = false
      }
      beat()
      // 只监听本机设置目录。登记命令只提示重扫，不把任务、路径或执行命令存进文件。
      const watcher = watch(dirname(path), (_, name) => {
        if (name === 'worker.json' || name === 'projects.changed') void refresh()
      })
      watcher.on('error', error => { scan.status = 'error'; scan.error = error.message; beat() })
      void refresh()
      const timer = setInterval(beat, interval)
      return async () => {
        stopped = true
        scheduler.stop()
        closeWorker()
        watcher.close()
        clearTimeout(next)
        clearInterval(timer)
        if (localHealth(path, identity).generation === generation) rmSync(file, { force: true })
      }
    },
  }
}
