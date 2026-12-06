/*
  ── 请求钩子的注册表 ────────────────────────────────────────────

  这一个文件存在的唯一理由是**打断依赖**。

  按直觉，`llm.ts` 直接 import 插件运行时最省事 —— 但那条边会把
  `api/llm` 和 `stores/game`（插件要读对话历史）连起来，
  而 `stores/ui` 已经 import 了 `api/llm`。稍不留神就是一个环，
  Vite 打包后在某个模块初始化顺序下变成 `undefined is not a function`，
  且只在特定页面复现 —— 那种 bug 花的排查时间是这里的十倍。

  所以中间加一层空的：这里只有"一个数组 + 一次 for 循环"，
  谁都不 import。`llm.ts` 从这边调，`plugins/runtime.ts` 往这边注册。

  方向永远是单向的：plugins → requestHooks ← llm。
*/

export interface HookRequest {
  url: string
  headers: Record<string, string>
  /** 已经序列化好的 JSON 字符串 */
  body: string
  /** 解析后的 body。改这个更省事，改完记得让返回值带上新的 `json` */
  json: unknown
  stream: boolean
  /** 是谁在发：通常就是模型名（叙事 / 结算 / 摘要共用一个端点，靠它区分） */
  who: string
}

export type BeforeRequestHook = (req: HookRequest) => HookRequest | void | Promise<HookRequest | void>

const hooks: BeforeRequestHook[] = []

export function registerBeforeRequest(fn: BeforeRequestHook): void {
  if (typeof fn === 'function') hooks.push(fn)
}

/** 有没有人管这件事。没有就短路 —— 每轮都多付一个 await 是不划算的 */
export function hasRequestHooks(): boolean {
  return hooks.length > 0
}

export function beforeRequestHookCount(): number {
  return hooks.length
}

/**
 * 依次过一遍钩子。**任何异常都吞掉**并保留上一个合格的请求。
 *
 * 插件的错误不该变成"这轮发不出去"。玩家装了个坏插件，
 * 最坏的结果应该是"插件没生效"，而不是"游戏不能玩了"。
 */
export async function applyRequestHooks(req: HookRequest): Promise<HookRequest> {
  let cur = req
  for (const fn of hooks) {
    try {
      const out = await fn(cur)
      if (out && typeof out === 'object') cur = out as HookRequest
    } catch (err) {
      console.warn('[plugins] beforeRequest 抛错，已跳过这一个：', err)
    }
  }
  return cur
}

/** 仅供测试 */
export function __clearRequestHooks(): void {
  hooks.length = 0
}
