import { describe, it, expect, afterEach } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { llmChat, parseSseLine, extractReasoning, extractContent, pickTextFromToolArgs, DEFAULT_LLM_CONFIG } from '@/api/llm'
import type { LLMConfig } from '@/types/cards'

/**
 * 思维链（`ChatMessage.reasoning`）的**边界**。
 *
 * ## 背景（2026-11）
 *
 * 玩家原话：「现在看不到模型的思维链」。
 *
 * 查下来两件事：
 *  1. 流式时它确实显示出来了，但回复一完成 `setStreamingReasoning(null)` ——
 *     思考就地蒸发，读完之后翻不回去；
 *  2. `LLMConfig.showReasoning` 那个开关**从来没有任何地方读它**，是个摆设。
 *
 * 修法是把它存进 `history`（跟着那条回复一起），开关控制存不存。
 *
 * ## 这一组测试盯的是**相反方向**的风险
 *
 * 存下来之后，`ChatMessage` 就从「两个字段」变成了「三个字段」，
 * 而每一轮都会把最近 12 条 history 拼进请求。**如果`reasoning` 跟着上送了**，
 * 会有两个后果：
 *  - 上下文体积凭空翻倍（思维链往往比正文长）；
 *  - 部分服务商对回传思考直接 400。
 *
 * 所以判据放在**请求体**上，而不是调用方的自觉：
 * 哪怕调用方原样把带 reasoning 的消息递进来，`buildBody` 也必须剥掉。
 */

function makeRecorder() {
  const bodies: Record<string, unknown>[] = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      try { bodies.push(JSON.parse(raw)) } catch { bodies.push({}) }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"choices":[{"message":{"content":"ok"}}]}')
    })
  })
  return {
    bodies,
    listen: () => new Promise<number>((r) =>
      server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port))),
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

const servers: ReturnType<typeof makeRecorder>[] = []

function cfg(port: number): LLMConfig {
  return {
    provider: 'custom', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'k',
    narrativeModel: 'm', analysisModel: 'm', temperature: 0.7, showReasoning: true,
  }
}

async function start() {
  const m = makeRecorder()
  servers.push(m)
  const port = await m.listen()
  return { m, config: cfg(port) }
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => s.close()))
})

describe('思维链 · 开关默认开', () => {
  it('★ 默认配置里 showReasoning 必须是 true', () => {
    /*
      ## 这条断言防的是一次真实事故（2026-11）
      这个字段以前**从来没被任何代码读过** —— 它在类型里躺着、设置页也能拨，
      但流式思维链是无条件显示的。等它终于接上逻辑时，默认值是 false，
      一下子把原本能看到的思维链藏了起来。玩家报「现在看不到思维链了」，
      看到的其实是我把门关上了。

      从这里起：默认开。想关的人自己关。
    */
    expect(DEFAULT_LLM_CONFIG.showReasoning).toBe(true)
  })

  it('默认叙事模型不是推理模型（所以默认情况下本来就看不到思维链）', () => {
    /*
      这条不是"要求"，是**记录事实**：`deepseek-chat` 不返回 `reasoning_content`。
      参考项目（luyu14039/pale-notes）有思维链，是因为它用 DeepSeek R1 驱动。
      玩家想看到思维链，得把叙事模型换成 `deepseek-reasoner` 这类。

      把它写成断言，是为了让下一个人（包括我）不在这件事上再绕一圈。
    */
    expect(/reasoner|(^|[-_/])r1($|[-_/])|o1|o3|thinking/i.test(DEFAULT_LLM_CONFIG.narrativeModel)).toBe(false)
  })
})

describe('SSE 解析 · finish_reason 不许被丢掉', () => {
  it('★ 只有 finish_reason、没有内容的那一帧也要返回', () => {
    /*
      流式响应的最后一帧通常长这样：`{"choices":[{"delta":{},"finish_reason":"length"}]}` ——
      没有 content、没有 reasoning，只有 finish_reason。

      以前的解析器最后一行是 `return chunk.content || chunk.reasoning ? chunk : null`，
      **这一帧会被当成空帧丢掉**，于是"撞到 token 上限"这个唯一的确定证据从来没被读到过。
    */
    const c = parseSseLine('data: {"choices":[{"delta":{},"finish_reason":"length"}]}')
    expect(c).not.toBeNull()
    expect(c?.finishReason).toBe('length')
  })

  it('内容和 finish_reason 同时出现时都保住', () => {
    const c = parseSseLine('data: {"choices":[{"delta":{"content":"尾声"},"finish_reason":"stop"}]}')
    expect(c?.content).toBe('尾声')
    expect(c?.finishReason).toBe('stop')
  })

  it('普通增量帧不受影响', () => {
    const c = parseSseLine('data: {"choices":[{"delta":{"content":"他"}}]}')
    expect(c?.content).toBe('他')
    expect(c?.finishReason).toBeUndefined()
  })
})

describe('思维链 · 不许跟着请求上送', () => {
  it('★ 消息里带着 reasoning，请求体里也必须没有', async () => {
    const { m, config } = await start()
    await llmChat({
      messages: [
        { role: 'system', content: '你是叙事者' },
        { role: 'assistant', content: '正文', reasoning: '我当时的思考过程' },
        { role: 'user', content: '继续' },
      ],
      config, model: 'm', stream: false,
    })

    const sent = JSON.stringify(m.bodies[0])
    expect(sent).not.toContain('我当时的思考过程')
    expect(sent).not.toContain('reasoning')
  })

  it('★ role 与 content 原样保留（剥字段不能顺手改内容）', async () => {
    const { m, config } = await start()
    await llmChat({
      messages: [
        { role: 'assistant', content: '正文', reasoning: '思考' },
        { role: 'user', content: '继续' },
      ],
      config, model: 'm', stream: false,
    })

    const msgs = (m.bodies[0] as { messages: { role: string; content: string }[] }).messages
    expect(msgs).toEqual([
      { role: 'assistant', content: '正文' },
      { role: 'user', content: '继续' },
    ])
  })

  it('不带 reasoning 的消息不受影响（没有字段就不会凭空多出来）', async () => {
    const { m, config } = await start()
    await llmChat({
      messages: [{ role: 'user', content: 'hi' }],
      config, model: 'm', stream: false,
    })
    const msgs = (m.bodies[0] as { messages: unknown[] }).messages
    expect(msgs).toEqual([{ role: 'user', content: 'hi' }])
  })
})

/*
  ── 字段名之争（2026-12）────────────────────────────────────────

  玩家原话：「有时候会看不到思考链」。

  原来只认 `reasoning_content` 和 `reasoning`。而这一层字段没有标准 ——
  各家、各家中转各叫各的。名字对不上就静默丢掉：不报错，只是"这一轮没想"。
  玩家以为是模型没想，其实是没读到。

  下面每条对应一个真实见过的写法。
*/
describe('extractReasoning：认得出各家叫法', () => {
  const cases: Array<[string, unknown, string]> = [
    ['DeepSeek / 多数国产中转', { choices: [{ delta: { reasoning_content: '想了一' } }] }, '想了一'],
    ['OpenRouter 简写', { choices: [{ delta: { reasoning: '想二' } }] }, '想二'],
    ['部分 Gemini 兼容层', { choices: [{ delta: { thinking: '想三' } }] }, '想三'],
    ['另一批兼容层', { choices: [{ delta: { thought: '想四' } }] }, '想四'],
    [
      'OpenRouter 数组形式',
      { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', text: '想五' }] } }] },
      '想五',
    ],
    // 非流式的形状：thinking 躺在 message 里
    ['非流式 message', { choices: [{ message: { reasoning_content: '想六', content: '正文' } }] }, '想六'],
  ]

  for (const [label, input, want] of cases) {
    it(label, () => {
      expect(extractReasoning(input)).toBe(want)
    })
  }

  it('什么都不给时返回空串，而不是 undefined', () => {
    expect(extractReasoning({ choices: [{ delta: { content: '只有正文' } }] })).toBe('')
    expect(extractReasoning(null)).toBe('')
    expect(extractReasoning(undefined)).toBe('')
  })

  it('既能吃整个响应体，也能吃裸 delta', () => {
    expect(extractReasoning({ reasoning_content: '裸的' })).toBe('裸的')
  })

  it('parseSseLine 走的是同一条路 —— 四种写法都能进 chunk.reasoning', () => {
    for (const key of ['reasoning_content', 'reasoning', 'thinking', 'thought']) {
      const line = `data: ${JSON.stringify({ choices: [{ delta: { [key]: 'x' } }] })}`
      expect(parseSseLine(line)?.reasoning, key).toBe('x')
    }
  })
})

/*
  ── 正文被包进工具调用（2026-12）──────────────────────────────

  玩家截图：正文整段消失，界面只剩「获得物品 / 人物更新」，
  思维链里写着 `Caches loaded. Executing submit_story_output.`。

  我们的请求体里从来没有 `tools`，所以那个工具是**插件注入**的
  （"工具+排版协同"那一类）。它本该在 fetch 层转回正文，某些形状下没转成功，
  于是正文躺在 `tool_calls[0].function.arguments` 里，而我们只读 `content`。

  这里只测"捞得出来"这件事，不测插件行为。
*/
describe('pickTextFromToolArgs：从工具参数里捞正文', () => {
  it('常见键名都能取到（取最长的那个字符串）', () => {
    const body = '雾从河面升上来，街灯一盏盏亮了。'.repeat(3)
    for (const key of ['text', 'content', 'story', 'output', 'narrative']) {
      const args = JSON.stringify({ [key]: body, tool: 'submit_story_output' })
      expect(pickTextFromToolArgs(args), key).toBe(body)
    }
  })

  it('段落数组按顺序拼起来', () => {
    const args = JSON.stringify({
      paragraphs: ['第一段正文，足够长到不会被当成噪音。', '第二段正文，同样足够长。'],
    })
    expect(pickTextFromToolArgs(args)).toContain('第一段正文')
    expect(pickTextFromToolArgs(args)).toContain('第二段正文')
  })

  it('不是 JSON 时，整段当正文（但太短的不算）', () => {
    expect(pickTextFromToolArgs('这是一段没有 JSON 包装的正文，长度足够。')).toBe('这是一段没有 JSON 包装的正文，长度足够。')
    expect(pickTextFromToolArgs('ok')).toBe('')
  })

  it('空值与垃圾输入返回空串，而不是抛异常', () => {
    expect(pickTextFromToolArgs(undefined)).toBe('')
    expect(pickTextFromToolArgs('')).toBe('')
    expect(pickTextFromToolArgs('{')).toBe('')
    expect(pickTextFromToolArgs(JSON.stringify({ small: 1 }))).toBe('')
  })

  it('extractContent 在 content 为空时会去 tool_calls 里找', () => {
    const body = '他把刀搁在桌上，刀尖朝着门口。'.repeat(3)
    const res = {
      choices: [{
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'x', type: 'function', function: { name: 'submit_story_output', arguments: JSON.stringify({ text: body }) } }],
        },
      }],
    }
    expect(extractContent(res)).toBe(body)
  })

  it('★ 结算 JSON 直接躺在 tool args 里时，原样交回（不能只取最长的那段字符串）', () => {
    const settlement = JSON.stringify({
      stateChanges: [],
      options: [{ id: 'a', text: '推开那扇门', style: 'neutral' }],
      memory: { bonds: [], threads: [], timeline: [] },
    })
    const res = {
      choices: [{
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'x', type: 'function', function: { name: 'submit_story_output', arguments: settlement } }],
        },
      }],
    }
    expect(extractContent(res)).toBe(settlement)
  })

  it('content 有内容时不去碰 tool_calls（避免把结构化数据当正文）', () => {
    const res = {
      choices: [{
        message: {
          role: 'assistant',
          content: '这是真正的正文。',
          tool_calls: [{ function: { arguments: JSON.stringify({ text: '别的什么东西' }) } }],
        },
      }],
    }
    expect(extractContent(res)).toBe('这是真正的正文。')
  })
})
