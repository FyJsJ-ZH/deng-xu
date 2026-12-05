import { describe, it, expect } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { llmChat } from '@/api/llm'
import { LlmError } from '@/api/llmErrors'
import type { LLMConfig } from '@/types/cards'

/**
 * 「自动重试功能关了，我自己手动重试」（2026-12）。
 *
 * 原来的行为：非流式一律三次（1 次原始 + 2 次退避重试）。
 * 问题不在"多花钱"，在**每多重试一次，屏幕上就多转一分钟**，而失败原因
 * 十次有九次根本不会变（Key 错、余额不足、地址不通、模型名不存在）。
 *
 * 这一组钉三件事：
 *   1. 关着 → 一次失败就停；
 *   2. 开着 → 还是三次（这个开关是真的有效，不是摆设）；
 *   3. **参数修正不受它管** —— max_tokens 超限压低重发、摘掉 response_format
 *      这些是"把这次请求改对了再发"，关掉等于功能缺失。
 */

type Hit = { path: string; body: Record<string, unknown> }

function server(handler: (hit: Hit, n: number) => { status: number; json: unknown }) {
  const hits: Hit[] = []
  const s = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      try { body = raw ? JSON.parse(raw) : {} } catch { /* 忽略 */ }
      const hit: Hit = { path: req.url || '', body }
      hits.push(hit)
      const out = handler(hit, hits.length)
      res.writeHead(out.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(out.json))
    })
  })
  return {
    hits,
    listen: () => new Promise<number>((r) =>
      s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port))),
    close: () => new Promise<void>((r) => s.close(() => r())),
  }
}

const cfg = (port: number, over: Partial<LLMConfig> = {}): LLMConfig => ({
  provider: 'custom',
  baseUrl: `http://127.0.0.1:${port}/v1`,
  apiKey: 'k',
  narrativeModel: 'm',
  analysisModel: 'm',
  temperature: 0.8,
  showReasoning: false,
  ...over,
})

const prompt = [{ role: 'user' as const, content: 'hi' }]

describe('自动重试开关', () => {
  it('★ 关着：500 只发一次就停', async () => {
    const s = server(() => ({ status: 500, json: { error: { message: 'boom' } } }))
    const port = await s.listen()
    try {
      const err = await llmChat({
        messages: prompt, config: cfg(port, { autoRetry: false }), model: 'm', stream: false,
      }).then(() => null, (e) => e)
      expect(err).toBeInstanceOf(LlmError)
      expect(s.hits).toHaveLength(1)
    } finally { await s.close() }
  }, 30_000)

  it('开着：同样 500，会退避重发到三次', async () => {
    const s = server(() => ({ status: 500, json: { error: { message: 'boom' } } }))
    const port = await s.listen()
    try {
      await llmChat({
        messages: prompt, config: cfg(port, { autoRetry: true }), model: 'm', stream: false,
      }).then(() => null, (e) => e)
      expect(s.hits).toHaveLength(3)
    } finally { await s.close() }
  }, 40_000)

  it('★ 不填这个字段 = 关（老存档不该突然开始自动重试）', async () => {
    const s = server(() => ({ status: 500, json: { error: { message: 'boom' } } }))
    const port = await s.listen()
    try {
      await llmChat({
        messages: prompt, config: cfg(port), model: 'm', stream: false,
      }).then(() => null, (e) => e)
      expect(s.hits).toHaveLength(1)
    } finally { await s.close() }
  }, 30_000)

  /**
   * 这一条是整组的重点：**别把"改对了再发"当成"重试"一起关掉**。
   *
   * 服务商嫌 max_tokens 太大时，正确的做法是用它报的上限压下去重发。
   * 如果这个也一起关掉，玩家填了 1000000 就永远只会看到一条 400，
   * 而这条 400 里明明写着正确答案。
   */
  it('★ 关着自动重试，max_tokens 超限时仍然压低重发', async () => {
    const s = server((_hit, n) => {
      if (n === 1) {
        return {
          status: 400,
          json: { error: { message: 'max_tokens must be less than or equal to 8192' } },
        }
      }
      return {
        status: 200,
        json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] },
      }
    })
    const port = await s.listen()
    try {
      const out = await llmChat({
        messages: prompt,
        config: cfg(port, { autoRetry: false }),
        model: 'm',
        stream: false,
        maxTokens: 65536,
      })
      expect(out.choices[0].message.content).toBe('ok')
      expect(s.hits).toHaveLength(2)
      // 第二次的额度必须真的被改小了
      expect(Number(s.hits[1].body.max_tokens)).toBeLessThanOrEqual(8192)
    } finally { await s.close() }
  }, 30_000)
})
