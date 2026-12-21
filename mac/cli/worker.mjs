import { randomUUID } from 'node:crypto'
import { appendFileSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { candidates, checkIgnored, disabled, git, inspect, localConfig, present, projectRoot, readWorker, switchFile } from '../executor/local-projects.mjs'
import { LEGACY_DELIVERY_FILE, PROJECT_FILE, composeProjectFile } from '../executor/project.ts'

export function setWorkerEnabled(enabled, settingsPath) {
  const file = switchFile(settingsPath)
  readWorker(settingsPath) // 损坏要先人工核对，不覆盖。
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  writeFileSync(temp, `${JSON.stringify({ enabled }, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
  try { renameSync(temp, file) } catch (error) { unlinkSync(temp); throw error }
}

export async function ensureIgnored(entries) {
  const configured = await git(homedir(), ['config', '--global', '--path', '--get', 'core.excludesFile'], 1)
  const file = configured || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git/ignore')
  if (!isAbsolute(file)) throw new Error('请将 core.excludesFile 设为绝对路径')
  let old = ''
  try { old = readFileSync(file, 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error }
  const lines = old.split(/\r?\n/)
  const missing = entries.filter(entry => !lines.includes(entry))
  if (!missing.length) return []
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${old && !old.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`)
  return [`git 全局忽略加了 ${missing.join('、')}（${file}）`]
}

const create = (path, data) => writeFileSync(path, data, { flag: 'wx', mode: 0o600 })
// rename 会覆盖目标。先排他创建硬链接；中断留下双份时下次明确报冲突。
function move(from, to) {
  linkSync(from, to)
  unlinkSync(from)
}

async function migrate(root, state, { description, untrack }) {
  const { file, tracked } = state
  if (file === disabled) throw new Error(`已注销，请先核对并恢复 ${disabled}`)
  if (tracked.some(path => ![PROJECT_FILE, LEGACY_DELIVERY_FILE].includes(path))) throw new Error('.bruma/ 还有其他已跟踪文件，请先备份并人工处理')
  if (tracked.length && !untrack) throw new Error(`已跟踪 ${tracked.join('、')}，请核对后显式加 --untrack`)
  if (file && !tracked.length) throw new Error(`${PROJECT_FILE} 已存在，不覆盖；旧顶层格式可直接使用`)
  const sources = new Map()
  for (const name of file ? [file, ...tracked.filter(path => path !== file)] : ['.boxci.yml', LEGACY_DELIVERY_FILE]) {
    if (present(join(root, name))) sources.set(name, readFileSync(join(root, name)))
  }
  if (!sources.size || tracked.some(path => !sources.has(path))) throw new Error('没有可迁移的旧配置或已跟踪文件缺失，请核对工作区')
  if (tracked.length && await git(root, ['diff', '--cached', '--name-only', '--', ...tracked])) throw new Error('旧配置有暂存改动，请先处理，未改索引')
  let text
  if (!file) {
    if (!description?.trim()) throw new Error('从旧文件迁移需要 --description')
    const boxci = sources.get('.boxci.yml')?.toString(), delivery = sources.get(LEGACY_DELIVERY_FILE)?.toString()
    text = composeProjectFile({ description, boxci, delivery }, true)
    const config = localConfig(text)
    if ((boxci !== undefined && !config.ci) || (delivery !== undefined && !config.cd)) throw new Error('旧配置为空，请先核对原件')
  }
  const backups = new Map()
  for (const [path, data] of sources) {
    const backup = join(root, path === '.boxci.yml' ? '.bruma/boxci.yml.bak' : `${path}.bak`)
    if (present(backup)) throw new Error(`${backup} 已存在，先核对备份，不覆盖`)
    backups.set(backup, data)
  }
  for (const [path, data] of backups) create(path, data)
  if (tracked.length) await git(root, ['rm', '--cached', '--', ...tracked])
  if (text) create(join(root, PROJECT_FILE), text)
  return `已迁移，原件保留，备份：${[...backups.keys()].join('、')}${tracked.length ? '；取消跟踪已暂存，请核对 git diff --cached' : ''}`
}

export async function changeProject(settings, action, cwd, options) {
  const root = await projectRoot(cwd)
  const item = (await candidates(settings)).find(project => project.path === root)
  if (!item) throw new Error('不在本机发现范围：请检查项目根下两层、排除目录和 GitHub origin 归属')
  if (item.error) throw new Error(item.error)
  const state = await inspect(root)
  const active = join(root, PROJECT_FILE), saved = join(root, disabled)
  if (action !== 'migrate' && state.tracked.length) throw new Error('.bruma/ 已被 Git 跟踪，请先核对并运行 project migrate --untrack')
  if (action === 'unregister' && state.file !== PROJECT_FILE) throw new Error('项目未登记')
  if (action === 'register' && !state.file) {
    if (present(join(root, LEGACY_DELIVERY_FILE)) || present(join(root, '.boxci.yml'))) throw new Error('发现旧配置，请用 project migrate --description 迁移，或先把原件另存后仅登记')
    if (!options.description?.trim()) throw new Error('首次登记需要 --description "一句话说明项目"')
  }
  await ensureIgnored(['.bruma/'])
  if (!state.folder) mkdirSync(dirname(active))
  await checkIgnored(root)
  let message
  if (action === 'migrate') message = await migrate(root, state, options)
  else if (action === 'unregister') {
    move(active, saved)
    message = `已注销，保留 ${disabled}`
  } else if (state.file === disabled) {
    move(saved, active)
    message = '已原样恢复登记'
  } else if (state.file) message = '已登记，原配置未改动'
  else {
    create(active, composeProjectFile({ description: options.description }))
    message = '已登记，未配置 CI/CD'
  }
  return { ...item, registered: action !== 'unregister', message }
}
