/** 用哪个 agent 的规则：配置怎么写、写错怎么说、一件活最后落到谁。模型不归中台定。 */
import { describe, expect, it } from 'vitest'
import { ConfigError, parseHubConfig } from '../../server/hub/config.ts'
import { DEFAULT_RULES, chooseAgent, namedAgent, parseAgentRules } from '../../server/hub/agents.ts'

const base = 'owner: me\nprojects:\n  - { name: acme, description: 网关, host: mac, path: /r }\n'

describe('agent 规则', () => {
  it('不写就用默认：herdr 用 claude，审查 claude 写的 xhigh、codex 写的 high', () => {
    expect(parseHubConfig(base).agents).toEqual(DEFAULT_RULES)
    expect(DEFAULT_RULES).toMatchObject({ herdr: 'claude', review: { claude: { effort: 'xhigh' }, codex: { effort: 'high' } } })
  })
  it('写全时逐项读出，只写一部分的其余用默认', () => {
    const config = parseHubConfig(base + 'agents:\n  herdr: codex\n  review:\n    claude: { effort: medium }\n')
    expect(config.agents).toEqual({ herdr: 'codex', review: { claude: { effort: 'medium' }, codex: { effort: 'high' } } })
  })
  it('写错时指出哪一项', () => {
    const bad = (yaml: string) => { try { parseHubConfig(base + yaml); return '' } catch (error) { expect(error).toBeInstanceOf(ConfigError); return (error as Error).message } }
    expect(bad('agents: { herdr: pi }')).toContain('agents.herdr')
    expect(bad('agents: { review: { claude: { effort: ultra } } } ')).toContain('effort')
    expect(bad('agents: { review: { gemini: { effort: high } } }')).toContain('agents.review 的键')
    expect(bad('agents: { review: { codex: { effort: high, depth: 3 } } }')).toContain('不认识 depth')
    expect(bad('agents: { reviewer: {} }')).toContain('不认识 reviewer')
    expect(() => parseHubConfig('owner: me\nprojects:\n  - { name: x, description: y, host: mac, path: /r, agent: gemini }\n')).toThrow(/第 1 项的 agent/)
  })
  it('模型不在中台配：还写着 model、headless 的，说清楚该去哪配（Mac 上的模型名中台核对不了，写错就静默卡在限流上）', () => {
    const bad = (yaml: string) => { try { parseHubConfig(base + yaml); return '' } catch (error) { return (error as Error).message } }
    expect(bad('agents:\n  review:\n    claude: { effort: xhigh, model: gpt-6.1-sol }\n')).toContain('agents.review.claude 不再写 model：模型跟执行方本机 Codex 的默认')
    expect(bad('agents: { headless: { model: gpt-6.1-sol } }')).toContain('不再写 headless')
  })
  it('项目可以登记自己的 agent', () => {
    expect(parseHubConfig('owner: me\nprojects:\n  - { name: x, description: y, host: mac, path: /r, agent: codex }\n').projects[0]?.agent).toBe('codex')
  })
  it('认得需求里的点名', () => {
    expect(namedAgent('用 codex 修一下')).toBe('codex')
    expect(namedAgent('让Claude Code 改个文案')).toBe('claude')
    expect(namedAgent('交给 claude 做')).toBe('claude')
    expect(namedAgent('看看 codex 的用量为什么涨了')).toBeUndefined()
  })
  it('落到谁：点名 > 无头用 codex > 项目 > 默认', () => {
    const rules = parseAgentRules({ herdr: 'claude' })
    expect(chooseAgent(rules, { mode: 'herdr', text: '加个开关' })).toEqual({ agent: 'claude' })
    expect(chooseAgent(rules, { mode: 'herdr', projectAgent: 'codex', text: '加个开关' })).toEqual({ agent: 'codex' })
    expect(chooseAgent(rules, { mode: 'headless', projectAgent: 'claude', text: '查汇率' })).toEqual({ agent: 'codex' })
    expect(chooseAgent(rules, { mode: 'headless', text: '用 claude 查汇率' })).toEqual({ agent: 'claude' })
    expect(chooseAgent(rules, { mode: 'herdr', projectAgent: 'claude', text: '用 codex 加个开关' })).toEqual({ agent: 'codex' })
  })
})
