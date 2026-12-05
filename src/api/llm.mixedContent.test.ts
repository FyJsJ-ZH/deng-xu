import { describe, it, expect, afterEach, vi } from 'vitest'
import { assertNotMixedContent } from '@/api/llm'
import { LlmError } from '@/api/llmErrors'

/**
 * 「同样的网络环境、API key 和地址，设置一致，但酒馆能出文，本项目却一直显示
 *  网络连接失败」（2026-12）。
 *
 * 这句话把范围锁死了。差别不在网络、不在服务商、不在配置，而在**谁发请求**：
 *
 * ```
 * 酒馆   本地 Node 服务端代发  → 不受 CORS、不受混合内容限制
 * 本项目 浏览器直发            → 两样都受
 * ```
 *
 * 浏览器对「HTTPS 页面里的 HTTP 请求」叫 mixed content，**在发出之前直接拒绝**，
 * fetch 抛 `TypeError: Failed to fetch`。服务商那边一条日志都不会有 ——
 * 所以从服务商后台查，永远是"没有请求"。
 *
 * 这一组钉住：这种情况要在**发请求之前**就说清楚，而不是让它落进
 * 「网络连接失败 / 检查网络或代理设置」那个笼统档。
 */

const stubLocation = (protocol: string, host = 'fyjsj-zh.github.io') => {
  vi.stubGlobal('location', { protocol, host })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('混合内容拦截', () => {
  it('★ https 页面 + http 局域网 IP → 直接判定为协议问题', () => {
    stubLocation('https:')
    expect(() => assertNotMixedContent('http://192.168.1.187:4100/v1'))
      .toThrow(LlmError)
  })

  it('★ 那句提示要说清「请求根本没发出去」——否则玩家会去查网络', () => {
    stubLocation('https:')
    const err = (() => {
      try { assertNotMixedContent('http://192.168.1.187:4100/v1') } catch (e) { return e as LlmError }
      return null
    })()
    expect(err).toBeInstanceOf(LlmError)
    const info = err!.info
    expect(info.message).toContain('HTTPS')
    expect(info.hint).toContain('不会离开浏览器')
    // 不许自动重试：协议不对，重试一百次也是同一个结果
    expect(info.retryable).toBe(false)
  })

  it('★ 三条出路都要写进提示（换 https / 给反代套证书 / 本地开发模式）', () => {
    stubLocation('https:')
    const err = (() => {
      try { assertNotMixedContent('http://10.0.0.5:8000/v1') } catch (e) { return e as LlmError }
      return null
    })()!
    expect(err.info.hint).toContain('https')
    expect(err.info.hint).toContain('localhost')
  })

  it('★ localhost 放行 —— Chrome 把它当潜在可信来源，豁免这条限制', () => {
    stubLocation('https:')
    expect(() => assertNotMixedContent('http://localhost:11434/v1')).not.toThrow()
    expect(() => assertNotMixedContent('http://127.0.0.1:4100/v1')).not.toThrow()
  })

  it('https 接口在 https 页面上当然放行', () => {
    stubLocation('https:')
    expect(() => assertNotMixedContent('https://api.example.com/v1')).not.toThrow()
  })

  it('页面本身就是 http 时，调 http 接口没问题（本地开发模式）', () => {
    stubLocation('http:', 'localhost:5199')
    expect(() => assertNotMixedContent('http://192.168.1.187:4100/v1')).not.toThrow()
  })

  it('Node / 测试环境没有 location → 什么都不做', () => {
    vi.stubGlobal('location', undefined)
    expect(() => assertNotMixedContent('http://192.168.1.187:4100/v1')).not.toThrow()
  })

  it('空地址不抛（交给后面的「接口地址没填」去说）', () => {
    stubLocation('https:')
    expect(() => assertNotMixedContent('')).not.toThrow()
  })
})
