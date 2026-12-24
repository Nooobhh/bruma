/** Independent model caller for evaluation. No tools are exposed to the model. */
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

export function modelJudge(config: ReturnType<typeof evaluationModel>, send: typeof fetch = fetch): Judge {
  return async input => {
    const response = await send(config.baseUrl + '/v1/chat/completions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: config.model, max_tokens: 32_000, ...(config.reasoning ? { reasoning_effort: 'high' } : {}), messages: [
        { role: 'system', content: EVALUATOR_SYSTEM }, { role: 'user', content: evaluatorMessage(input) },
      ] }), signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(config.model + ': HTTP ' + response.status)
    const content = (await response.json() as any).choices?.[0]?.message?.content
    if (typeof content !== 'string') throw new Error(config.model + ': No text response')
    const evaluation = parseEvaluatorReply(content, input.dir, input.pr)
    if (!evaluation.files.length || !evaluation.cases.length) throw new Error(config.model + ': No usable evaluator tests')
    return JSON.stringify(evaluation)
  }
}

