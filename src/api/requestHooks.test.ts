import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  applyRequestHooks,
  beforeRequestHookCount,
  hasRequestHooks,
  registerBeforeRequest,
  __clearRequestHooks,
  type HookRequest,
} from './requestHooks'

const req = (): HookRequest => ({
  url: 'https://example.com/v1/chat/completions',
  headers: { 'Content-Type': 'application/json' },
  body: '{"messages":[{"role":"user","content":"你好"}]}',
  json: { messages: [{ role: 'user', content: '你好' }] },
  stream: true,
  who: 'narrator',
})

describe('请求钩子', () => {
  beforeEach(() => {
    __clearRequestHooks()
  })

  it('没注册时短路，不该多付开销', async () => {
    expect(hasRequestHooks()).toBe(false)
    const r = req()
    expect(await applyRequestHooks(r)).toBe(r)
  })

  it('钩子能改 body，后面的钩子拿到的是改过的那份', async () => {
    registerBeforeRequest(r => {
      const j = r.json as { messages: Array<{ content: string }> }
      j.messages[0]!.content = '改过的'
      return { ...r, json: j }
    })
    registerBeforeRequest(r => {
      const j = r.json as { messages: Array<{ content: string }> }
      j.messages[0]!.content += '+第二次'
      return { ...r, json: j }
    })
    const out = await applyRequestHooks(req())
    expect((out.json as { messages: Array<{ content: string }> }).messages[0]!.content).toBe('改过的+第二次')
    expect(beforeRequestHookCount()).toBe(2)
  })

  /*
    ⚠️ 这一条是整层的底线。

    插件写坏了不该让游戏不能玩。玩家装了十个插件，其中一个在
    `beforeRequest` 里抛错 —— 结果必须是"这个插件没生效"，
    而不是"每一轮都发不出去"。
  */
  it('钩子抛错时被跳过，请求照常发出（不吞掉别的钩子的改动）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    registerBeforeRequest(() => {
      throw new Error('插件炸了')
    })
    registerBeforeRequest(r => ({ ...r, who: 'still-works' }))
    const out = await applyRequestHooks(req())
    expect(out.who).toBe('still-works')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('钩子返回 undefined 也算"不干预"，保留上一版', async () => {
    registerBeforeRequest(r => {
      r.who = 'mutated-in-place'
      return undefined
    })
    const out = await applyRequestHooks(req())
    expect(out.who).toBe('mutated-in-place')
  })

  it('异步钩子按顺序等完再下一个', async () => {
    const order: string[] = []
    registerBeforeRequest(async r => {
      await Promise.resolve()
      order.push('a')
      return r
    })
    registerBeforeRequest(async r => {
      order.push('b')
      return r
    })
    await applyRequestHooks(req())
    expect(order).toEqual(['a', 'b'])
  })
})
