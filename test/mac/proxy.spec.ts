/** 执行方起的命令跟随 macOS 系统代理：系统代理开着就带代理变量，关了、读不到、不是 macOS 都直连。 */
import { describe, expect, it } from 'vitest'
import { proxyEnv, systemProxy } from '../../mac/executor/proxy.ts'

// `scutil --proxy` 在开着 Clash Verge 系统代理的 Mac 上的原样输出。
const ON = `<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : 10.0.0.0/8
    3 : localhost
    4 : *.local
    5 : <local>
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 7897
  SOCKSProxy : 127.0.0.1
}`
const OFF = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  FTPPassive : 1
  HTTPEnable : 0
  HTTPSEnable : 0
}`

describe('跟随系统代理', () => {
  it('系统代理开着：git、gh、codex 认的大小写变量都带上；本机地址和系统里设的例外不走代理', () => {
    const skip = 'localhost,127.0.0.1,::1,.local'
    expect(proxyEnv(ON)).toEqual({ HTTPS_PROXY: 'http://127.0.0.1:7897', https_proxy: 'http://127.0.0.1:7897', HTTP_PROXY: 'http://127.0.0.1:7897', http_proxy: 'http://127.0.0.1:7897', NO_PROXY: skip, no_proxy: skip })
  })
  it('系统代理关着、只开了一种、端口不像端口', () => {
    expect(proxyEnv(OFF)).toEqual({})
    expect(proxyEnv('')).toEqual({})
    const only = proxyEnv('  HTTPSEnable : 1\n  HTTPSPort : 7897\n  HTTPSProxy : 127.0.0.1\n  HTTPEnable : 0\n  HTTPPort : 7897\n  HTTPProxy : 127.0.0.1\n')
    expect(only).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:7897' })
    expect(only.HTTP_PROXY).toBeUndefined()
    expect(proxyEnv('  HTTPSEnable : 1\n  HTTPSPort : x\n  HTTPSProxy : 127.0.0.1\n')).toEqual({})
  })
  it('进程自己已经带了代理变量就听它的；读不到（不是 macOS、scutil 出错）当没开代理', () => {
    expect(systemProxy({ env: { https_proxy: 'http://10.0.0.1:1' }, read: () => ON })).toEqual({})
    expect(systemProxy({ env: {}, read: () => ON })).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:7897' })
    expect(systemProxy({ env: {}, read: () => { throw new Error('spawn scutil ENOENT') } })).toEqual({})
  })
})
