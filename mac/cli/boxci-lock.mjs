import { closeSync, constants, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const O_EXLOCK = 0x20
const macOS = process.platform === 'darwin'

export class LocalLockTimeout extends Error {}

function alive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

function metadata(file) {
  try {
    const text = readFileSync(file, 'utf8')
    try { return JSON.parse(text) } catch { return { pid: Number(text) || undefined } }
  } catch { return undefined }
}

/** macOS 内核锁会随进程退出自动释放；锁文件保留，避免 unlink 与下一位持锁者竞态。 */
export async function acquireLocalLock({ home, project, stages, source, platform = process.platform, waitMs = 60 * 60 * 1000, intervalMs = 1000, onWait = () => {} }) {
  const macOS = platform === 'darwin'
  const file = join(home, 'local.lock')
  const deadline = Date.now() + waitMs
  let told = false
  for (;;) {
    mkdirSync(home, { recursive: true })
    let fd
    let created = false
    if (macOS) {
      try {
        fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK | O_EXLOCK, 0o600)
        try { created = readFileSync(file, 'utf8').length === 0 } catch {}
      } catch (error) {
        if (!['EAGAIN', 'EWOULDBLOCK', 'EACCES'].includes(error.code)) throw error
      }
    } else {
      try { fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600); created = true }
      catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    if (fd !== undefined) {
      const existing = metadata(file)
      if (!created && existing?.pid && existing.pid !== process.pid && alive(existing.pid) && !existing.token) {
        closeSync(fd)
      } else {
        const holder = { pid: process.pid, token: randomUUID(), source, project, stages, startedAt: new Date().toISOString() }
        ftruncateSync(fd, 0)
        writeSync(fd, JSON.stringify(holder))
        return () => {
          const current = metadata(file)
          if (current?.pid === holder.pid && current?.token === holder.token) {
            if (macOS) ftruncateSync(fd, 0)
            else rmSync(file, { force: true })
          }
          closeSync(fd)
        }
      }
    }
    let holder = metadata(file)
    if (holder?.pid && !alive(holder.pid)) {
      const current = metadata(file)
      if (JSON.stringify(current) === JSON.stringify(holder)) {
        if (!macOS) rmSync(file, { force: true })
        else {
          let fd
          try { fd = openSync(file, constants.O_RDWR | constants.O_NONBLOCK | O_EXLOCK) }
          catch (error) {
            if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') continue
            throw error
          }
          try {
            const locked = metadata(file)
            if (JSON.stringify(locked) === JSON.stringify(holder)) ftruncateSync(fd, 0)
            holder = metadata(file)
          } finally { closeSync(fd) }
        }
      }
    }
    if (Date.now() >= deadline) throw new LocalLockTimeout(`等了太久，本机 boxci 一直被进程 ${holder?.pid ?? '未知'} 占着`)
    if (!told) {
      told = true
      onWait(holder)
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
}
