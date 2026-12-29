/** Independent model caller for evaluation. No tools are exposed to the model. */
import { setTimeout as sleep } from 'node:timers/promises'
import { JEV_ENV_FILE, envFile } from '../../shared/jev-config.ts'
import { EVALUATOR_SYSTEM, evaluatorMessage, parseEvaluatorReply, type EvaluationInput } from './evaluator.ts'

export type Judge = (input: EvaluationInput) => Promise<string>
const TIMEOUT_MS = 5 * 60_000

export function evaluationModel(settings: unknown, env: Record<string, string | undefined> = process.env, file = JEV_ENV_FILE): { baseUrl: string; model: string; apiKey: string; reasoning?: boolean } {
  const values = envFile(file)
  const baseUrl = env.JEV_BASE_URL || values.JEV_BASE_URL
  if (!baseUrl) throw new Error('Missing JEV_BASE_URL in environment or ' + file)
  const configured = (settings as { evaluate?: unknown } | undefined)?.evaluate
  if (!Array.isArray(configured) || !configured.length) throw new Error('executor.json must configure an evaluate model')
  const item = configured[0]
  const apiKey = typeof item?.env === 'string' && (env[item.env] || values[item.env])
  if (typeof item?.env !== 'string' || typeof item.model !== 'string' || !apiKey) throw new Error('Configured evaluate model has no credentials')
  return { baseUrl: baseUrl.replace(/\/+$/, ''), model: item.model, apiKey, ...(item.reasoning === true ? { reasoning: true } : {}) }
}

export function completionsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '')
  if (base.endsWith('/chat/completions')) return base
  return base + (base.endsWith('/v1') ? '' : '/v1') + '/chat/completions'
}

const TRANSIENT = new Set([408, 429, 500, 502, 503, 504])
interface JudgeOptions { wait?: (ms: number) => Promise<void>; retries?: number; baseDelayMs?: number }

export function modelJudge(config: ReturnType<typeof evaluationModel>, send: typeof fetch = fetch, options: JudgeOptions = {}): Judge {
  const url = completionsUrl(config.baseUrl)
  const { wait = sleep, retries = 2, baseDelayMs = 2000 } = options
  const request = async (body: string): Promise<Response> => {
    for (let attempt = 0; ; attempt++) {
      const delay = baseDelayMs * 2 ** attempt
      let response: Response
      try {
        response = await send(url, {
          method: 'POST', headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' },
          body, signal: AbortSignal.timeout(TIMEOUT_MS),
        })
      } catch (error) {
        const transient = error instanceof TypeError || (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
        if (!transient || attempt >= retries) throw new Error(config.model + ': ' + String(error).replaceAll(config.apiKey, '[redacted]'))
        await wait(delay)
        continue
      }
      if (response.ok) return response
      if (!TRANSIENT.has(response.status) || attempt >= retries) throw new Error(config.model + ': HTTP ' + response.status)
      const seconds = response.headers.get('Retry-After')
      await wait(seconds && /^\d+$/.test(seconds) ? Math.min(Number(seconds), 30) * 1000 : delay)
    }
  }
  return async input => {
    const response = await request(JSON.stringify({ model: config.model, max_tokens: 32_000, ...(config.reasoning ? { reasoning_effort: 'high' } : {}), messages: [
      { role: 'system', content: EVALUATOR_SYSTEM }, { role: 'user', content: evaluatorMessage(input) },
    ] }))
    const content = (await response.json() as any).choices?.[0]?.message?.content
    if (typeof content !== 'string') throw new Error(config.model + ': No text response')
    const evaluation = parseEvaluatorReply(content, input.dir, input.pr)
    if (!evaluation.files.length || !evaluation.cases.length) throw new Error(config.model + ': No usable evaluator tests')
    return JSON.stringify(evaluation)
  }
}

