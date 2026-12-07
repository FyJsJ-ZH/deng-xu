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
