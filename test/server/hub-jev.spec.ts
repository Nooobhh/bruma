/** Jev 判断器：只验证请求怎么拼、回答怎么读，用假的网络请求，不联网。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { jevJudge } from '../../server/hub/jev.ts'
import { loadJevConfig, type JevConfig } from '../../shared/jev-config.ts'
import type { Project } from '../../server/hub/projects.ts'

const config: JevConfig = { baseUrl: 'https://router.example', apiKey: 'test-key', model: 'jev-latest', path: '/v1/systemone' }
const projects: Project[] = [
  { name: 'acme', description: 'API 网关', host: 'mac', path: '/p/acme' },
  { name: 'fork-api', description: 'ForkAPI 分叉', host: 'mac', path: '/p/fork-api' },
]
function fake(answers: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = []
  const send = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response(status === 200 ? JSON.stringify({ answers }) : 'region blocked', { status })
  }) as typeof fetch
  return { send, calls }
}

describe('Jev 判断器', () => {
  it('把原话和项目登记表拼成一次请求，三个问题一起问', async () => {
    const { send, calls } = fake({ work: { noul: 0.96 }, project: { probabilities: { acme: 0.9, 'fork-api': 0.06, none: 0.04 } }, mode: { probabilities: { interactive: 0.2, oneshot: 0.8 } } })
    await jevJudge(config, send)({ text: '把 acme 的依赖升一下', projects })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://router.example/v1/systemone')
    expect(calls[0]!.init.headers).toMatchObject({ Authorization: 'Bearer test-key' })
    const body = JSON.parse(String(calls[0]!.init.body))
    expect(body).toMatchObject({ model: 'jev-latest', state: '来源：Alma 主对话\n消息：把 acme 的依赖升一下' })
    expect(Object.keys(body.questions)).toEqual(['work', 'project', 'mode'])
    expect(body.questions.project.criteria).toEqual({ acme: 'API 网关', 'fork-api': 'ForkAPI 分叉', none: '不属于以上任何项目，或与具体项目无关' })
  })
  it('读回答：是非题取把握大的一边，选择题取概率最高的，执行方式换成中台自己的叫法', async () => {
    const { send } = fake({ work: { noul: 0.96 }, project: { probabilities: { acme: 0.9, none: 0.1 } }, mode: { probabilities: { interactive: 0.2, oneshot: 0.8 } } })
    expect(await jevJudge(config, send)({ text: 't', projects })).toEqual({
      work: { value: true, p: 0.96 }, project: { value: 'acme', p: 0.9 }, mode: { value: 'headless', p: 0.8 } })
  })
  it('“不是要做的事”和“无具体项目”也读得对', async () => {
    const { send } = fake({ work: { noul: 0.08 }, project: { choice: 'none', confidence: 0.7 }, mode: { choice: 'interactive', confidence: 0.6 } })
    expect(await jevJudge(config, send)({ text: 't', projects })).toEqual({
      work: { value: false, p: 0.92 }, project: { value: null, p: 0.7 }, mode: { value: 'herdr', p: 0.6 } })
  })
  it('接口报错、回答缺东西，都抛出来，报错里不带密钥', async () => {
    const blocked = jevJudge(config, fake({}, 451).send)({ text: 't', projects })
    await expect(blocked).rejects.toThrow('Jev 返回 HTTP 451：region blocked')
    await expect(blocked).rejects.not.toThrow(/test-key/)
    await expect(jevJudge(config, fake({ project: { choice: 'none' }, mode: { choice: 'oneshot' } }).send)({ text: 't', projects })).rejects.toThrow('没有是非题的概率')
    await expect(jevJudge(config, fake({ work: { noul: 0.9 }, project: { choice: 'none' }, mode: { choice: 'weekly' } }).send)({ text: 't', projects })).rejects.toThrow('没见过的执行方式')
  })
})

describe('Jev 接入配置', () => {
  it('环境变量优先，没有再读文件；缺地址或密钥时报错', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bruma-jev-'))
    try {
      const file = join(dir, 'jev.env')
      expect(() => loadJevConfig({}, file)).toThrow(/缺少 JEV_BASE_URL 或 JEV_API_KEY/)
      writeFileSync(file, '# 注释\nJEV_BASE_URL=https://from-file.example/\nJEV_API_KEY="file-key"\n')
      expect(loadJevConfig({}, file)).toEqual({ baseUrl: 'https://from-file.example', apiKey: 'file-key', model: 'jev-latest', path: '/v1/systemone' })
      expect(loadJevConfig({ JEV_API_KEY: 'env-key', JEV_MODEL: 'jev-1.14.0' }, file)).toMatchObject({ apiKey: 'env-key', model: 'jev-1.14.0' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
