/** Independent model caller for evaluation. No tools are exposed to the model. */
import { JEV_ENV_FILE, envFile } from '../../shared/jev-config.ts'
import { EVALUATOR_SYSTEM, evaluatorMessage, parseEvaluatorReply, type EvaluationInput } from './evaluator.ts'

export type Judge = (input: EvaluationInput) => Promise<string>
const TIMEOUT_MS = 5 * 60_000

export function evaluationModels(settings: unknown, env: Record<string, string | undefined> = process.env, file = JEV_ENV_FILE): { baseUrl: string; models: { model: string; apiKey: string; reasoning?: boolean }[] } {
  const values = envFile(file)
  const baseUrl = env.JEV_BASE_URL || values.JEV_BASE_URL
  if (!baseUrl) throw new Error('Missing JEV_BASE_URL in environment or ' + file)
  const configured = (settings as { evaluate?: unknown } | undefined)?.evaluate
  if (!Array.isArray(configured) || !configured.length) throw new Error('executor.json must configure at least one evaluate model')
  const models = configured.flatMap((item: any) => {
    if (typeof item?.env !== 'string' || typeof item.model !== 'string') return []
    const apiKey = env[item.env] || values[item.env]
    return apiKey ? [{ model: item.model, apiKey, ...(item.reasoning === true ? { reasoning: true } : {}) }] : []
  })
  if (!models.length) throw new Error('No configured evaluate model has credentials')
  return { baseUrl: baseUrl.replace(/\/+$/, ''), models }
}

export function modelJudge(config: ReturnType<typeof evaluationModels>, send: typeof fetch = fetch): Judge {
  return async input => {
    const errors: string[] = []
    const outputs: string[] = []
    for (const model of config.models) {
      try {
        const response = await send(config.baseUrl + '/v1/chat/completions', {
          method: 'POST', headers: { Authorization: 'Bearer ' + model.apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: model.model, max_tokens: 32_000, ...(model.reasoning ? { reasoning_effort: 'high' } : {}), messages: [
            { role: 'system', content: EVALUATOR_SYSTEM }, { role: 'user', content: evaluatorMessage(input) },
          ] }), signal: AbortSignal.timeout(TIMEOUT_MS),
        })
        if (!response.ok) throw new Error('HTTP ' + response.status)
        const content = (await response.json() as any).choices?.[0]?.message?.content
        if (typeof content !== 'string') throw new Error('No text response')
        let evaluation
        try { evaluation = parseEvaluatorReply(content, input.dir, input.pr) }
        catch { throw new Error('Unusable evaluator response') }
        if (!evaluation.files.length || !evaluation.cases.length) throw new Error('No usable evaluator tests')
        outputs.push(content)
      } catch (error) { errors.push(model.model + ': ' + (error instanceof Error ? error.message : error)) }
    }
    if (!outputs.length) throw new Error('All evaluation models failed: ' + errors.join('; '))
    const merged = outputs.map(content => parseEvaluatorReply(content, input.dir, input.pr))
    const files = new Map(merged.flatMap(item => item.files.map(file => [file.path, file] as const)))
    const cases = new Map(merged.flatMap(item => item.cases.map(test => [test.file + '::' + test.name, test] as const)))
    return JSON.stringify({ files: [...files.values()], cases: [...cases.values()], gaps: [...new Set(merged.flatMap(item => item.gaps))] })
  }
}

