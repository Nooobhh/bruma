import { closeSync, constants, ftruncateSync, mkdirSync, openSync, readFileSync, truncateSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const O_EXLOCK = 0x20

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
export async function acquireLocalLock({ home, project, stages, source, waitMs = 60 * 60 * 1000, intervalMs = 1000, onWait = () => {} }) {
  if (process.platform !== 'darwin') throw new Error('本机 boxci 锁仅支持 macOS')
  const file = join(home, 'local.lock')
  const deadline = Date.now() + waitMs
  let told = false
  for (;;) {
    mkdirSync(home, { recursive: true })
    let fd
    let created = false
    try {
      fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK | O_EXLOCK, 0o600)
      try { created = readFileSync(file, 'utf8').length === 0 } catch {}
    } catch (error) {
      if (!['EAGAIN', 'EWOULDBLOCK', 'EACCES'].includes(error.code)) throw error
    }
    if (fd !== undefined) {
      const existing = metadata(file)
      if (!created && existing?.pid && existing.pid !== process.pid && alive(existing.pid) && !existing.token) {
        closeSync(fd)
      } else {
        const holder = { pid: process.pid, token: randomUUID(), source, project, stages, startedAt: new Date().toISOString() }
        ftruncateSync(fd, 0)
        writeSync(fd, JSON.stringify(holder))
        let released = false
        const release = () => {
          if (released) return
          released = true
          const current = metadata(file)
          if (current?.pid === holder.pid && current?.token === holder.token) {
            ftruncateSync(fd, 0)
            truncateSync(file, 0)
          }
          closeSync(fd)
        }
        const handlers = new Map()
        for (const signal of ['SIGINT', 'SIGTERM']) {
          const handler = () => {
            release()
            process.removeListener(signal, handler)
            process.kill(process.pid, signal)
          }
          handlers.set(signal, handler)
          process.once(signal, handler)
        }
        return () => {
          for (const [signal, handler] of handlers) process.removeListener(signal, handler)
          release()
        }
      }
    }
    let holder = metadata(file)
    if (holder?.pid && !alive(holder.pid)) {
      const current = metadata(file)
      if (JSON.stringify(current) === JSON.stringify(holder)) {
        const fd = openSync(file, constants.O_RDWR | constants.O_NONBLOCK | O_EXLOCK)
        try {
          const locked = metadata(file)
          if (JSON.stringify(locked) === JSON.stringify(holder)) {
            ftruncateSync(fd, 0)
            truncateSync(file, 0)
          }
          holder = metadata(file)
        } finally { closeSync(fd) }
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
