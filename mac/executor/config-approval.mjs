import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

export const approvedConfigsFile = settingsPath => join(dirname(settingsPath), 'approved-configs.json')

function validate(data, file) {
  const map = value => value && typeof value === 'object' && !Array.isArray(value)
  const valid = ([path, entry]) => isAbsolute(path) && map(entry) &&
    (Object.keys(entry).length === 4 || (Object.keys(entry).length === 5 && entry.externalOwner === true)) &&
    typeof entry.revision === 'string' && /^[a-f0-9]{64}$/.test(entry.revision) &&
    typeof entry.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(entry.repo) &&
    ['ci', 'cd', 'full'].includes(entry.integration) && typeof entry.approvedAt === 'string' &&
    Number.isFinite(Date.parse(entry.approvedAt)) && new Date(entry.approvedAt).toISOString() === entry.approvedAt
  if (!map(data) || data.version !== 1 || Object.keys(data).length !== 2 || !map(data.approved) || !Object.entries(data.approved).every(valid)) {
    throw new Error(`配置确认记录格式非法，请核对 ${file}`)
  }
  return data
}

function read(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return { version: 1, approved: {} }
  if (!stat.isFile()) throw new Error(`配置确认记录不是普通文件：${file}`)
  let data
  try { data = JSON.parse(readFileSync(file, 'utf8')) }
  catch { throw new Error(`配置确认记录损坏或不可读，请核对 ${file}`) }
  return validate(data, file)
}

export function readApprovedConfig(settingsPath, projectPath) {
  return read(approvedConfigsFile(settingsPath)).approved[projectPath]
}

function update(settingsPath, projectPath, entry) {
  const file = approvedConfigsFile(settingsPath), temp = `${file}.${randomUUID()}.tmp`
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // CLI 和 Worker 可能同时修改不同项目，避免旧快照写回已撤销的批准。
  const lock = `${file}.lock`
  try { writeFileSync(lock, '', { flag: 'wx', mode: 0o600 }) }
  catch { throw new Error(`配置确认记录正被修改，请稍后重试：${file}`) }
  try {
    const data = read(file)
    if (entry) data.approved[projectPath] = entry
    else if (Object.hasOwn(data.approved, projectPath)) delete data.approved[projectPath]
    else return
    writeFileSync(temp, JSON.stringify(validate(data, file), null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  } finally {
    rmSync(lock, { force: true })
    rmSync(temp, { force: true })
  }
}

export function approveProjectConfig(settingsPath, projectPath, { revision, repo, integration, externalOwner }) {
  update(settingsPath, projectPath, { revision, repo, integration, ...(externalOwner ? { externalOwner: true } : {}), approvedAt: new Date().toISOString() })
}

export function clearApprovedConfig(settingsPath, projectPath) {
  update(settingsPath, projectPath)
}
