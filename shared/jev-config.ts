/** 经模型网关调模型要的接入信息：中台的研判、执行方的批评都从这里读。 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface JevConfig { baseUrl: string; apiKey: string; model: string; path: string }
export const JEV_ENV_FILE = join(homedir(), '.config', 'bruma', 'jev.env')

/** 读一份每行 KEY=VALUE 的文件；没有这个文件就是空的。 */
export function envFile(file: string): Record<string, string | undefined> {
  const values: Record<string, string | undefined> = {}
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const at = line.indexOf('=')
      if (at > 0 && !line.trim().startsWith('#')) values[line.slice(0, at).trim()] = line.slice(at + 1).trim().replace(/^(['"])(.*)\1$/, '$2')
    }
  }
  return values
}

/** 接入信息从环境变量读，没有再读 `file`（每行 KEY=VALUE）。缺地址或密钥时报错，报错里不带密钥。 */
export function loadJevConfig(env: Record<string, string | undefined> = process.env, file = JEV_ENV_FILE): JevConfig {
  const values = envFile(file)
  const read = (name: string) => env[name] || values[name]
  const baseUrl = read('JEV_BASE_URL'), apiKey = read('JEV_API_KEY')
  if (!baseUrl || !apiKey) throw new Error(`缺少 JEV_BASE_URL 或 JEV_API_KEY：设成环境变量，或写进 ${file}（每行 KEY=VALUE）`)
  return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, model: read('JEV_MODEL') ?? 'jev-latest', path: read('JEV_PATH') ?? '/v1/systemone' }
}
