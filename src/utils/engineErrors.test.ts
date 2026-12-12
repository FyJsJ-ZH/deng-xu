import { describe, it, expect } from 'vitest'
import { describeEmptyNarrative, describeEmptySettlement } from '@/utils/engineErrors'

/**
 * 「模型给了空正文」的归因。
 *
 * 玩家实测：在局内设置里填了「单次回复上限」，再点重新生成，屏幕上只有
 * 「模型返回了空内容，请检查模型名称与接口地址」—— 模型名和地址都没坏，
 * 是思考模式把 max_tokens 吃光了。
 *
 * 这里钉的就是"不同成因必须给出不同的下一步"，而且**都要能照着改**。
 */

describe('空正文归因', () => {
  it('★ 思考链吃光额度 → 说清是额度问题，并给出两个改法', () => {
    const msg = describeEmptyNarrative({
      finishReason: 'length',
      reasoning: '让我构思：这一场要写他从门里出来……',
      maxTokens: 2048,
      thinkingLikely: true,
    })
    expect(msg).toContain('思考链')
    expect(msg).toContain('2048')
    // 第一改法：留空让程序推算（它会自动给思考垫 4096 的余量）
    expect(msg).toContain('留空')
    expect(msg).toMatch(/思考模式/)
    // 绝不能再说"检查模型名称与接口地址"——那是让它去查没坏的东西
    expect(msg).not.toContain('接口地址')
  })

  it('★ 撞到额度但一条思维链都没有 → 这是纯额度问题', () => {
    const msg = describeEmptyNarrative({ finishReason: 'length', maxTokens: 1024 })
    expect(msg).toContain('1024')
    expect(msg).toContain('上限')
    expect(msg).not.toContain('思考链')
  })

  /*
    ⚠️ 2026-11：玩家连报两轮「正文回空」，而兜底那句让他去查模型名与地址 ——
    两样都是好的。真正的原因是额度不够，只是**Gemini 把这件事写成了 `MAX_TOKENS`**，
    而我们只认小写 `length`，于是判成"没撞上限"，落到兜底。
  */
  it('★ Gemini 的 MAX_TOKENS 也算撞上限（别因为大小写与写法不同就漏判）', () => {
    for (const r of ['MAX_TOKENS', 'max_tokens', 'MAX_OUTPUT_TOKENS', 'max_completion_tokens']) {
      const msg = describeEmptyNarrative({ finishReason: r, maxTokens: 6196 })
      expect(msg, r).toContain('6196')
      expect(msg, r).toContain('上限')
    }
  })

  it('只有思维链、没有 finish_reason（部分中转不给） → 仍然指向额度与思考模式', () => {
    const msg = describeEmptyNarrative({ reasoning: '想了一大段', thinkingLikely: true, maxTokens: 3000 })
    expect(msg).toMatch(/额度|思考模式/)
  })

  /*
    兜底这一条被改过两次：
    第一版说「检查模型名称与接口地址」—— 玩家刚测通过，等于让他去查没坏的东西；
    第二版补了「也可能这个中转在排队」—— 玩家自己说清了那家是云反代、不排队。

    现在的版本只讲证据：回包里 `choices` 完整、`finish_reason` 有值、
    `content` 是空字符串，所以不是接线问题。
  */
  it('★ 什么都没给 → 不再让人去查模型名/地址，也不再提排队', () => {
    const msg = describeEmptyNarrative({})
    expect(msg).toContain('content')
    expect(msg).toContain('原始回包')
    // 两个已经被证伪的归因，一句都不许留
    expect(msg).not.toContain('排队')
    expect(msg).not.toMatch(/请检查模型名称与接口地址/)
    // 要给一个真能做的下一步
    expect(msg).toMatch(/重试|换/)
  })

  it('没填过 max_tokens 时不编一个数字出来', () => {
    const msg = describeEmptyNarrative({ finishReason: 'length', reasoning: '想了很久' })
    expect(msg).toContain('当前上限')
    expect(msg).not.toMatch(/undefined|NaN/)
  })
})

/*
  ── 结算回空：和"JSON 坏了"必须分开说（2026-12）──────────────

  玩家原话：「一样的模型，之前能结算，最近却经常无法结算」，
  错误只有一句「无法解析模型返回的 JSON：内容为空」。

  「内容为空」和「JSON 格式坏」要做的事完全相反：
  前者查额度和上下文，后者才需要看原始输出。归成一类，
  玩家只能瞎试。
*/
describe('结算空返回归因', () => {
  it('撞了输出上限 → 说清是额度，并指向结算模型', () => {
    const msg = describeEmptySettlement({
      finishReason: 'MAX_TOKENS', budget: 32768, completionTokens: 32768,
    })
    expect(msg).toContain('额度用完')
    expect(msg).toContain('结算模型')
  })

  it('思考吃掉八成额度 → 也归到额度问题', () => {
    const msg = describeEmptySettlement({
      finishReason: 'stop', budget: 32768, completionTokens: 30000, reasoningTokens: 29000,
    })
    expect(msg).toContain('额度用完')
    // 要把证据摆出来，玩家才能确认不是瞎猜
    expect(msg).toContain('思考 29000')
  })

  it('没有 finish_reason → 明说"HTTP 通了但内容是空的"，不给假原因', () => {
    const msg = describeEmptySettlement({ budget: 32768, inputChars: 14000 })
    expect(msg).toContain('空')
    expect(msg).toContain('14 千字')
    // 不能说成"模型名写错了" —— 那是另一类错误的措辞
    expect(msg).not.toContain('模型名')
  })

  it('有 finish_reason 但不撞上限 → 报出它，建议重试或换模型', () => {
    const msg = describeEmptySettlement({ finishReason: 'stop', budget: 32768 })
    expect(msg).toContain('finish_reason=stop')
    expect(msg).toContain('再点一次')
  })

  it('试过多档额度时把次数说出来', () => {
    const msg = describeEmptySettlement({ finishReason: 'stop', budget: 65536, tried: 2 })
    expect(msg).toContain('试了 2 档额度')
  })
})

/*
  ── 「一秒就报空」必须和「等了三分半」分开说（2026-12）──

  玩家原话：「才把我的行动发过去一秒就连续只思考不落笔吗？」

  他抓的是两处不对：一是"一秒"根本来不及想，二是"连着几次"而自动重试是关的。
  所以这里断言三件事：用时进文案、finish_reason 进文案、不再写"连着几次"。
*/
describe('空叙事的用时与 finish_reason', () => {
  it('一秒返回 → 文案写"用时 0.x 秒就返回了空包"', () => {
    const msg = describeEmptyNarrative({ finishReason: 'stop', elapsedMs: 1200 })
    expect(msg).toContain('秒就返回了空包')
    expect(msg).toContain('finish_reason=stop')
    expect(msg).not.toContain('连着几次')
  })

  it('等很久才回空 → 写成"等了 N 秒"', () => {
    const msg = describeEmptyNarrative({ finishReason: 'stop', elapsedMs: 210_000 })
    expect(msg).toContain('等了 210 秒')
  })

  it('finish_reason=tool_calls → 直接指向插件，别说"只思考没落笔"', () => {
    const msg = describeEmptyNarrative({ finishReason: 'tool_calls', elapsedMs: 900 })
    expect(msg).toContain('工具调用')
    expect(msg).toContain('插件')
    // 这条最容易被误读成"模型想太多"，所以明确不许出现
    expect(msg).not.toContain('只思考')
  })

  it('撞上限时也带上用时（玩家要判断是"额度不够"还是"很快就放弃"）', () => {
    const msg = describeEmptyNarrative({ finishReason: 'length', maxTokens: 8192, elapsedMs: 43_000 })
    expect(msg).toContain('8192')
    expect(msg).toContain('43 秒')
  })
})
