import { emitEvent, installTavernShim, substituteParams } from './tavernShim'
import { getPluginList, loadPluginList, readPluginCode, updatePlugin } from './registry'
import { beforeRequestHookCount, registerBeforeRequest } from '@/api/requestHooks'
import type { DxPluginHook } from './types'

/*
  ── 执行模型：一次，尽量早，挂了就记下来 ──────────────────────

  酒馆插件本来由酒馆的扩展加载器在页面启动时 eval 一次，之后靠着事件活一辈子。
  我们照抄这个形状：

    · 起点在 `main.tsx`，早于 React 挂载 —— 必须抢在第一次 `llmChat` 之前，
      因为双马尾这类插件的全部作用就是**包装 window.fetch**
    · 只执行一次。脚本自己会往 `window.__twintailPlugin__` 这类全局上挂单例，
      重复执行会自己检测并跳过（它们都写了 `if (window.X) return`）
    · 抛错不冒泡。一个插件跑挂不该让整个游戏白屏 ——
      错写进 `lastError`，面板上看得见

  ## 为什么不用 iframe / Worker 隔离

  因为插件要改的是**同一个 window 上的 fetch**。跨了边界就改不到，
  等于没装。这是功能本身就要求的耦合，不是偷懒。

  所以这里的"保护"只到"不崩"为止，不假装有沙箱。
*/

/** 每个插件的执行结果，面板读它 */
const runResult = new Map<string, { ok: boolean; error?: string; ms: number }>()

let booted = false
let bootPromise: Promise<void> | null = null

/**
 * 全局总闸（2026-12）。
 *
 * ## 为什么需要它
 *
 * 玩家截图里连着四次 524、一次 503，模型是 `gemini-4-argon-high`，
 * 而插件面板上写着「工具+排版协同已注入」。这两件事之间有没有因果，
 * **不看日志判断不出来** —— 但排查时必须能一分钟内把它排除掉。
 *
 * 原来的做法是进插件页一个个点开关，然后刷新；而"关掉要刷新才生效"
 * 这条规则本身就会让人怀疑自己没关干净。
 *
 * 一个总闸把这件事压缩成一次点击 + 一次刷新。
 *
 * ## 为什么存在 localStorage 而不是 IndexedDB
 *
 * 它是个**开关**，不是数据。APK 那边有个 `ls-backup.json` 会镜像
 * localStorage，出问题时它能跟着一起被备份出来 —— 排查时有用。
 */
const DISABLED_KEY = 'pale-notes-plugins-off'

export function pluginsDisabled(): boolean {
  try {
    return localStorage.getItem(DISABLED_KEY) === '1'
  } catch {
    return false
  }
}

export function setPluginsDisabled(off: boolean): void {
  try {
    if (off) localStorage.setItem(DISABLED_KEY, '1')
    else localStorage.removeItem(DISABLED_KEY)
  } catch { /* 隐私模式下写不了，总闸退化成"这次会话有效" */ }
}

export function getRunResults(): ReadonlyMap<string, { ok: boolean; error?: string; ms: number }> {
  return runResult
}

/** 把一个插件源码变成可执行函数，顺手塞进 sourceURL 方便 DevTools 里断点 */
function compile(plugin: { id: string; name: string; kind: string }, code: string): () => unknown {
  const isHook = plugin.kind === 'hook'
  // `hook` 用函数体（`return {...}` 那种）；其余是完整脚本，直接求值
  const body = isHook ? code : code
  const src = `${body}\n//# sourceURL=dengxu-plugin://${plugin.id}/${encodeURIComponent(plugin.name).slice(0, 40)}.js`
  // eslint-disable-next-line no-new-func
  return new Function(src) as () => unknown
}

async function runOne(meta: { id: string; name: string; version: string; kind: string }, code: string): Promise<void> {
  const t0 = performance.now()
  try {
    const fn = compile(meta, code)
    const result = fn()
    const ms = Math.round(performance.now() - t0)

    // `kind: 'hook'` 的返回值就是钩子表；别的类型不看返回值
    if (meta.kind === 'hook' && result && typeof result === 'object') {
      const hook = result as DxPluginHook
      if (typeof hook.beforeRequest === 'function') registerBeforeRequest(hook.beforeRequest)
    }

    runResult.set(meta.id, { ok: true, ms })
    await updatePlugin(meta.id, { lastRunAt: Date.now(), lastRunMs: ms, lastError: undefined })
  } catch (err) {
    const ms = Math.round(performance.now() - t0)
    const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    runResult.set(meta.id, { ok: false, error: message, ms })
    await updatePlugin(meta.id, { lastRunAt: Date.now(), lastRunMs: ms, lastError: message })
    console.warn(`[plugins] 「${meta.name}」执行失败：`, err)
  }
}

/**
 * 加载并执行所有启用的插件。**幂等** —— 重复调用返回同一个 Promise。
 *
 * 失败不 reject：这个函数的调用方在 `main.tsx`，那里没有人 await 它，
 * reject 只会变成一条 unhandled rejection 噪音。
 */
export function bootstrapPlugins(): Promise<void> {
  if (bootPromise) return bootPromise
  bootPromise = (async () => {
    installTavernShim()
    /*
      总闸关着就**只装 shim、不跑脚本**。
      shim 还是要装：有些代码路径会摸 `window.SillyTavern` 确认在不在，
      少一个全局对象会变成另一类报错，排查时反而更乱。
    */
    if (pluginsDisabled()) {
      booted = true
      return
    }
    const list = await loadPluginList()
    for (const meta of list) {
      if (!meta.enabled) continue
      // 上一个版本留下的错误别带到这一版：这次跑成功了，面板上就该是干净的
      const code = await readPluginCode(meta.id)
      if (!code) {
        runResult.set(meta.id, { ok: false, error: '源码丢失（索引还在，内容为空）', ms: 0 })
        continue
      }
      await runOne(meta, code)
    }
    booted = true
    emitEvent('APP_READY')
    emitEvent('EXTENSIONS_FIRST_LOAD')
  })()
  return bootPromise
}

/**
 * 新装一个插件后立刻跑它，不用刷新页面。
 * 已经跑过的插件不重跑 —— 它们在自己的全局上挂了单例，重跑等于自检跳过，
 * 但会把 `runResult` 刷成"这次成功了"，掩盖掉真正的问题。
 */
export async function runPluginNow(meta: { id: string; name: string; version: string; kind: string }): Promise<void> {
  installTavernShim()
  if (runResult.has(meta.id)) return
  const code = await readPluginCode(meta.id)
  if (!code) {
    runResult.set(meta.id, { ok: false, error: '源码丢失', ms: 0 })
    return
  }
  await runOne(meta, code)
}

export function isBooted(): boolean {
  return booted
}

/* ────────────────────── 请求钩子 ────────────────────── */

/*
  钩子的真身在 `api/requestHooks.ts`（一个谁都不 import 的空注册表，
  为的是让 `api/llm` 不必反向依赖插件层）。这里只负责把插件的
  `beforeRequest` 注册进去，之后由 `llm.ts` 在每次请求前调用。

  注意顺序：hook 插件改的是**结构化对象**，酒馆脚本包的是 `window.fetch`。
  两者都能改请求，差别是前者拿得到 `json.messages[i].content`，
  后者只有字符串。结构化那条先跑，包装那条后跑（它在 fetch 里生效）。
*/

/* ────────────────────── 回合节点事件 ────────────────────── */

/**
 * 把本作的回合节点翻译成酒馆的事件名。
 *
 * 插件订阅这些是为了"在模型说话之后"做事 —— 比如双马尾那类会把
 * 上一轮正文缓存起来做对比。名字对不上就等于没订阅，所以这里是一张显式表，
 * 不做"猜"。
 */
export function emitTurnStart(): void {
  emitEvent('GENERATION_STARTED', 'normal', false)
}

export function emitTurnEnd(text: string): void {
  emitEvent('MESSAGE_RECEIVED', 0)
  emitEvent('CHARACTER_MESSAGE_RENDERED', 0)
  emitEvent('GENERATION_ENDED', text)
}

export function emitUserMessage(text: string): void {
  emitEvent('MESSAGE_SENT', text)
}

export function emitChatChanged(): void {
  emitEvent('CHAT_CHANGED', 'dengxu')
}

/** 供面板显示：当前有几个 hook 插件的 `beforeRequest` 在生效 */
export function activeHookCount(): number {
  return beforeRequestHookCount()
}

/** 仅供测试 */
export function __resetRuntime(): void {
  runResult.clear()
  booted = false
  bootPromise = null
}

/** 面板打开时顺手确认一下列表是最新的 */
export { getPluginList }
export { substituteParams }
