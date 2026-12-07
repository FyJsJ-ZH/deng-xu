/**
 * 「模型给了空正文」时，到底该怎么说。
 *
 * ## 为什么单独一个函数（2026-11 玩家实测）
 *
 * 他在局内设置里填了「单次回复上限」，然后点「重新生成」，
 * 屏幕上只有一句：
 *
 * > 模型返回了空内容，请检查模型名称与接口地址。
 *
 * 而模型名和接口都没问题 —— 真正发生的是：**思考模式**先把额度吃光了。
 * DeepSeek 的 V4 系列默认开着思考，`max_tokens` 是"思维链 + 正文"的**总量**；
 * 填小了（比如 2048），思维链写到一半额度就没了，`content` 一个字都还没开始。
 *
 * 那句话在这种场景下是**误导**：它让玩家去查一个没坏的东西。
 * 而只要说得准一点，他自己两下就能改对：把上限调大，或者把思考关掉。
 *
 * 判据全部来自流里实际看到的东西（`finish_reason` + 有没有思维链），
 * 不猜。
 */

import { isLimitFinish } from '@/utils/truncation'

export interface EmptyNarrativeInfo {
  /** 流里最后一帧的 finish_reason；`length` = 撞到 max_tokens */
  finishReason?: string
  /** 收到的思维链全文 */
  reasoning?: string
  /** 这一次请求实际用的 max_tokens（可能来自玩家手填） */
  maxTokens?: number
  /** 是不是默认会思考的模型 */
  thinkingLikely?: boolean
}

/** 思考链 + 正文的最小可用额度：低于这个数，思考模式几乎必然把正文饿死 */
export const THINKING_MIN_MAX_TOKENS = 4096

export function describeEmptyNarrative(info: EmptyNarrativeInfo): string {
  const limit = typeof info.maxTokens === 'number' && info.maxTokens > 0
    ? `${Math.floor(info.maxTokens)} token`
    : '当前上限'
  const hasReasoning = !!info.reasoning?.trim()
  /*
    ⚠️ **别只认小写 `length`**（2026-11，玩家连报两轮「正文回空」）。

    各家对"撞到输出上限"的写法不一样：OpenAI/DeepSeek 是 `length`，
    Gemini 与它的兼容层/中转常用 `MAX_TOKENS`。只认 `length` 的后果是：
    额度不够那一轮被判成"没撞上限"，于是走到兜底那句
    「模型返回了空内容，请检查模型名称与接口地址」——
    玩家去查一个没坏的东西，真正的原因被藏起来。判据见 `isLimitFinish`。
  */
  const hitLimit = isLimitFinish(info.finishReason)

  if (hitLimit && hasReasoning) {
    return `思考链把 ${limit} 的额度用完了，正文一个字都还没开始写。`
      + '把「单次回复上限」留空（让程序按篇幅推算，它会自动给思考留出余量），'
      + '或者在模型设置里把「思考模式」改成「关闭」。'
  }

  if (hitLimit) {
    return `这一轮撞到了 ${limit} 的输出上限，正文还没写出来就被切断了。`
      + '把「单次回复上限」调大一些（或者直接留空）。'
  }

  if (hasReasoning && info.thinkingLikely) {
    return '模型只回了思考过程，没有落笔。多半是额度太紧 —— '
      + `把「单次回复上限」留空，或调到 ${THINKING_MIN_MAX_TOKENS} 以上，或把「思考模式」关掉再试。`
  }

  /*
    ⚠️ 措辞别枚举"试过哪几条路"（2026-12）。

    原来写的是「流式、整段返回、追加提醒后再要一次都不行」。加了
    「输出方式」开关之后这句会骗人：选「一直流式」时根本没走整段返回，
    选「整式」时也没走流式；「追加提醒」那一趟还受「失败后自动重试」控制，
    关着的时候它一次都不会发生。

    枚举越是具体，越容易在功能变化之后变成假话。这里只说结论。
  */
  return '模型连着几次都只思考、没落笔。'
    + '模型名和接口地址没坏 —— 下面的原始回包可以作证：`choices` 是完整的、'
    + '`finish_reason` 有值，只是 `content` 是空字符串。'
    + '再点一次「重试」常常就过去了；总是这样的话，在设置里换一个不那么"闷"的模型最省事。'
}

/**
 * 数据结算**回了空内容**时的解释（2026-12）。
 *
 * ## 为什么单独写一条
 *
 * 玩家原话：「一样的模型，之前能结算，最近却经常无法结算」，
 * 截图里的错误是「无法解析模型返回的 JSON：内容为空」。
 *
 * 「内容为空」这四个字对玩家没有任何用 —— 它和"解析失败"被归成了一类，
 * 而两者要做的事完全相反：
 *
 *   · 解析失败（有内容但 JSON 坏了）→ 换模型 / 看原始输出
 *   · 内容为空（上游一个字都没给）→ 额度、上下文长度、或者上游就那样
 *
 * 所以这里把能拿到的证据摆出来：`finish_reason` 是什么、输出用了多少 token、
 * 其中思考占了多少、这一轮读进去多少字。
 */
export interface EmptySettlementInfo {
  finishReason?: string
  /** 服务商回的 usage（可能没有） */
  completionTokens?: number
  reasoningTokens?: number
  /** 这一轮请求的 max_tokens */
  budget?: number
  /** 结算 user 消息的字符数（输入规模） */
  inputChars?: number
  /** 试过几档额度 */
  tried?: number
}

export function describeEmptySettlement(info: EmptySettlementInfo): string {
  const budget = info.budget && info.budget > 0 ? `${info.budget} token` : '当前上限'
  const tried = info.tried && info.tried > 1 ? `（试了 ${info.tried} 档额度）` : ''
  const input = info.inputChars ? `这一轮读了约 ${Math.round(info.inputChars / 1000)} 千字进去。` : ''
  const usageBits: string[] = []
  if (typeof info.completionTokens === 'number') usageBits.push(`输出 ${info.completionTokens} token`)
  if (typeof info.reasoningTokens === 'number' && info.reasoningTokens > 0) {
    usageBits.push(`其中思考 ${info.reasoningTokens}`)
  }
  const usageText = usageBits.length ? `（${usageBits.join('，')}）` : ''

  const limitHit = isLimitFinish(info.finishReason)
  const thinkAteIt = typeof info.reasoningTokens === 'number'
    && typeof info.budget === 'number'
    && info.budget > 0
    && info.reasoningTokens >= info.budget * 0.8

  if (limitHit || thinkAteIt) {
    return `结算模型把 ${budget} 的额度用完了，正文 JSON 一个字都没写出来${usageText}${tried}。`
      + '把「结算模型」换成一个不想事的（比如 flash 这档），'
      + '这样它的额度全落在 JSON 上。'
  }

  if (!info.finishReason) {
    return `结算模型回了个空：HTTP 是通的，但 content 里什么都没有${usageText}${tried}。`
      + input
      + '这种多半是上下文太长被上游静默截断，或者这家在排队时直接回空。'
      + '先把「结算模型」换一个稳的试试；还是空的话，去右下角调试面板看原始回包。'
  }

  return `结算模型回了空内容（finish_reason=${info.finishReason}）${usageText}${tried}。`
    + input
    + '模型名和地址都没坏，再点一次常常就过去了；连着几次都这样，换一个结算模型最省事。'
}
