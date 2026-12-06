/*
  ── 插件：为什么要有这个东西 ──────────────────────────────────────

  玩家原话：「我想要跟酒馆一样的可导入插件之类的，之前给你发了酒馆 apk，
  给我做一个这样的功能出来」。

  酒馆那套东西能做的、本作原本做不到的，其实只有一件事：
  **在请求发出去之前，改它。**

  预设（`PresetLibrary` 那一摞）只能往 system prompt 里塞文字 ——
  它改的是"说什么"。而酒馆插件（比如那双马尾）改的是"怎么发"：
  把长词从中间劈开、在不同位置插随机 padding、把一段正文伪装成 tool call、
  抹掉别的插件留下的指纹。这些动作发生在 `fetch` 的入参上，
  没有一份提示词能表达。

  所以这一层不碰提示词，只管三件事：

    1. 存 —— 一段 JS（通常是酒馆的 stscript JSON），留在 IndexedDB
    2. 跑 —— 页面起来时执行，抢在第一次 `llmChat` 之前包住 `window.fetch`
    3. 兜 —— 它要的 `SillyTavern.getContext()` 这类东西，我们现编一个

  ⚠️ 边界：这是**本机浏览器里跑的脚本**，和酒馆扩展同一性质。
  我们不做沙箱，也不可能做 —— 它要改 `fetch`，就必须有真 `fetch`。
  能做的只有"跑挂了别把整个游戏带下水"，见 `runtime.ts`。
*/

import type { BeforeRequestHook } from '@/api/requestHooks'

/** 插件从哪来 —— 决定导入时怎么解析、面板上怎么解释它 */
export type PluginKind =
  /** 酒馆扩展脚本：`{ "type": "script", "content": "(function(){...})()" }` */
  | 'stscript'
  /** 裸 JS 文件（有人直接把 .js 丢过来） */
  | 'js'
  /** 本作自己的小钩子：一段被包在 `export default` 里的函数，见下方 `DxPluginHook` */
  | 'hook'

export interface DxPlugin {
  id: string
  /** 显示名。酒馆脚本自带 `name` 字段，优先用它 */
  name: string
  /** 脚本自报的版本，没有就空串 */
  version: string
  kind: PluginKind
  /**
   * 源码。可能很大 —— 双马尾 5.2.18 是 **1.85 MB**，
   * 所以它只能住 IndexedDB，不能进 localStorage（5 MB 上限，还得跟存档抢）。
   */
  code: string
  enabled: boolean
  addedAt: number
  /** 上一次执行的结果；成功时清空 */
  lastError?: string
  lastRunAt?: number
  /** 执行耗时（毫秒）。几百毫秒说明它启动时干了重活，值得提一句 */
  lastRunMs?: number
}

/**
 * `kind: 'hook'` 的插件拿到的东西。
 *
 * 这一种是给"想改点东西但不想写酒馆扩展"的人用的：
 * 一个函数，拿到本作的上下文，返回补丁。
 *
 * 现在只开放一个位置 —— `beforeRequest`，也就是请求发出去之前。
 * 别的钩子（改存档、改渲染）等真有人要再说；开太多口子，
 * 以后每个都要维护，而实际用的人只会用一个。
 */
export interface DxPluginHook {
  name?: string
  version?: string
  /**
   * @param req  即将发出的请求（已被 llm.ts 组装好，可以直接改）
   * @returns    返回新对象则替换，返回 undefined/void 则不干预
   */
  beforeRequest?: BeforeRequestHook
}

/*
  `HookRequest` 的真身在 `api/requestHooks.ts` —— 那边是所有人都能 import 的
  空壳注册表，这边只是为了"插件作者只需要认一个 import"而转发一次。
*/
export type { HookRequest, BeforeRequestHook } from '@/api/requestHooks'
/** 面板上一次「导入」的结果 —— 导入可能一次收好几个文件，各自成败不同 */
export interface ImportOutcome {
  file: string
  ok: boolean
  /** 成功时说明它是什么（"酒馆脚本 · 双马尾插件 v5.2.18"） */
  what?: string
  /** 失败原因，或者"这不是插件，是预设"这类分流提示 */
  message?: string
  /** 分流：拿到的是预设/角色卡/世界书时，告诉面板该往哪儿导 */
  redirectTo?: 'preset' | 'world' | 'card'
  /** 成功落库后的 id —— 面板拿它立刻跑一次，不用刷新 */
  id?: string
}
