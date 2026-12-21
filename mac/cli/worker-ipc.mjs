// 一个连接只收一个 JSON 请求。私有短目录兼容 macOS 的 Unix socket 路径上限；不复用旧进程的地址。
import { createConnection, createServer } from 'node:net'
import { mkdirSync, rmdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

const endpoint = generation => `/tmp/bruma-${generation}/worker.sock`
export function serveWorker(generation, handle) {
  const path = endpoint(generation)
  mkdirSync(dirname(path), { mode: 0o700 })
  const server = createServer(socket => {
    let input = ''
    socket.on('error', () => {})
    socket.setEncoding('utf8').setTimeout(5000, () => socket.destroy())
    socket.on('data', async chunk => {
      input += chunk
      if (input.length > 1_048_576) return socket.destroy()
      if (!input.includes('\n')) return
      socket.pause().setTimeout(0)
      try { socket.end(JSON.stringify({ ok: true, ...await handle(JSON.parse(input)) })) }
      catch (error) { socket.end(JSON.stringify({ ok: false, error: error.message })) }
    })
  })
  server.listen(path)
  return () => {
    server.close()
    rmdirSync(dirname(path))
  }
}

export async function callWorker(health, request) {
  const offline = () => Object.assign(Error('本机 Worker 不在线，请先启动 Bruma.app 或检查 bruma health'), { exit: 75 })
  if (!health.online || !/^[a-f0-9-]{36}$/.test(health.generation)) throw offline()
  const path = endpoint(health.generation)
  if (statSync(dirname(path), { throwIfNoEntry: false })?.uid !== process.getuid()) throw offline()
  const response = await new Promise((resolve, reject) => {
    const socket = createConnection({ path }, () => socket.write(JSON.stringify(request) + '\n'))
    let output = ''
    socket.setEncoding('utf8').setTimeout(120_000, () => socket.destroy(Error('超时')))
    socket.on('data', chunk => { output += chunk })
    socket.on('end', () => resolve(output))
    socket.on('error', () => reject(socket.connecting || !socket.bytesWritten ? offline() : Error('Worker 连接中断，请先查任务状态，不要重复提交')))
  })
  if (!response) throw offline()
  const result = JSON.parse(response)
  if (!result.ok) throw Error(result.error)
  return result
}
