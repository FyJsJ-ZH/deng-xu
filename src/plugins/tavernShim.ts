import { useGameStore } from '@/stores/game'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'

/*
  ── 酒馆兼容层：为什么需要它，以及它到底骗了谁 ────────────────

  酒馆扩展脚本第一行通常是 `const ctx = SillyTavern.getContext()`。
  没有这行能拿到的东西，脚本在 `<script>` 求值阶段就抛 ReferenceError，
  一行都不执行 —— 不是"功能少了点"，是整个插件不存在。

  所以这一层的目标不是"完整实现酒馆"，是**让脚本活过初始化**：

    · 它读的每个字段都得在，哪怕是空壳
    · 它写的地方不能炸（`extensionSettings.foo.bar = 1` 必须成立）
    · 它注册的事件得有地方挂，而且我们**真的会 emit**

  最后一条是重点。如果只是空壳不 emit，插件会"装上了但什么都不做"——
  那种失败最难查，因为面板上一切正常。所以 `emitEvent` 是真的往
  本作的回合节点上接的（见 `runtime.ts`）。

  ## 故意不做的事

  不做 Proxy 大兜底（未知属性返回空壳）。试过，结果是插件读到一个
  万物皆可调用的对象，一路顺利跑到底、然后什么都不干 ——
  对着一个空壳演了三百行。宁可让它抛错并显示在面板上。

  只有 `libs` 例外：那里面装的是 lodash / showdown 之类的工具库，
  脚本调 `_.cloneDeep(x)` 只是想要个拷贝，给它一个空壳不会改变语义。
*/

/** 事件名 → 处理函数。一个事件可以有多个订阅者。 */
type Handler = (...args: unknown[]) => void
const handlers = new Map<string, Set<Handler>>()

/** 酒馆里常见的事件名。列出来是为了让 `Object.keys(eventTypes)` 也说得过去 */
const KNOWN_EVENTS = [
  'APP_READY',
  'SETTINGS_LOADED',
  'CHAT_CHANGED',
  'CHAT_LOADED',
  'CHAT_CREATED',
  'MESSAGE_SENT',
  'MESSAGE_RECEIVED',
  'MESSAGE_EDITED',
  'MESSAGE_DELETED',
  'MESSAGE_SWIPED',
  'MESSAGE_UPDATED',
  'USER_MESSAGE_RENDERED',
  'CHARACTER_MESSAGE_RENDERED',
  'CHARACTER_EDITED',
  'CHARACTER_DELETED',
  'CHARACTER_PAGE_LOADED',
  'GROUP_UPDATED',
  'GENERATION_STARTED',
  'GENERATION_ENDED',
  'GENERATION_STOPPED',
  'GENERATION_AFTER_COMMANDS',
  'GENERATION_BEFORE_COMMANDS',
  'WORLDINFO_UPDATED',
  'WORLDINFO_SETTINGS_UPDATED',
  'EXTENSIONS_FIRST_LOAD',
  'EXTRAS_CONNECTED',
  'ONLINE_STATUS_CHANGED',
  'PRESET_CHANGED',
  'MAIN_API_CHANGED',
  'SD_CONNECTION_STATE_CHANGED',
]

const knownSet = new Set(KNOWN_EVENTS)

/**
 * `eventTypes.CHAT_CHANGED` 之类一律返回字符串本身。
 * 未知的也返回名字 —— 脚本自己定义的事件名不该被吞掉。
 */
export const eventTypes: Record<string, string> = new Proxy({} as Record<string, string>, {
  get: (_t, key) => (typeof key === 'string' ? key : undefined),
  ownKeys: () => KNOWN_EVENTS,
  getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: '' }),
  has: (_t, key) => typeof key === 'string' && knownSet.has(key),
})

export interface EventSource {
  on: (name: string, fn: Handler) => void
  once: (name: string, fn: Handler) => void
  off: (name: string, fn?: Handler) => void
  removeListener: (name: string, fn?: Handler) => void
  emit: (name: string, ...args: unknown[]) => void
}

export const eventSource: EventSource = {
  on: (name, fn) => {
    if (typeof fn !== 'function') return
    let set = handlers.get(name)
    if (!set) {
      set = new Set()
      handlers.set(name, set)
    }
    set.add(fn)
  },
  once: (name, fn) => {
    const wrap: Handler = (...args) => {
      eventSource.off(name, wrap)
      fn(...args)
    }
    eventSource.on(name, wrap)
  },
  off: (name, fn) => {
    const set = handlers.get(name)
    if (!set) return
    if (fn) set.delete(fn)
    else set.clear()
    if (!set.size) handlers.delete(name)
  },
  removeListener: (name, fn) => eventSource.off(name, fn),
  emit: (name, ...args) => {
    const set = handlers.get(name)
    if (!set) return
    // 抄一份再遍历：处理函数里 off 自己是常见写法
    for (const fn of [...set]) {
      try {
        fn(...args)
      } catch (err) {
        // 插件的事件处理炸了，不该打断本作的回合流程
        console.warn(`[plugins] 事件 ${name} 的处理函数抛错：`, err)
      }
    }
  },
}

/** 本作主动触发一个事件（`runtime.ts` 在回合节点上调） */
export function emitEvent(name: string, ...args: unknown[]): void {
  eventSource.emit(name, ...args)
}

/* ────────────────────────── 上下文 ────────────────────────── */

/**
 * 设置容器：读到一个不存在的键时**自动创建空对象**。
 *
 * 为什么不是普通对象：脚本普遍写
 *
 *     const s = oai_settings.x ?? {};
 *     s.deep.field = 1;      // ← 这一行在普通 {} 上会炸
 *
 * 空对象兜底后这一行能过去。多出来的空键没有副作用 —— 没人会去枚举它。
 */
function looseSettings(): Record<string, unknown> {
  const target: Record<string, unknown> = {}
  return new Proxy(target, {
    get(t, key) {
      if (typeof key !== 'string') return undefined
      if (!(key in t)) t[key] = {}
      return t[key]
    },
    set(t, key, value) {
      if (typeof key === 'string') t[key] = value
      return true
    },
  })
}

/** lodash/showdown 这类工具库的空壳：调用、取值、new 都返回它自己 */
function anyTool(): unknown {
  const p: unknown = new Proxy(function placeholder() {}, {
    get: (_t, key) => {
      if (key === Symbol.toPrimitive) return () => ''
      if (key === 'toString') return () => ''
      if (key === 'then') return undefined // 别让 await 把它当成 Promise
      return p
    },
    apply: () => p,
    construct: () => p as object,
  })
  return p
}

const libs = new Proxy({} as Record<string, unknown>, {
  get: (t, key) => {
    if (typeof key !== 'string') return undefined
    if (!(key in t)) t[key] = anyTool()
    return t[key]
  },
})

const extensionSettings = looseSettings()
const extensionPrompts: Record<string, unknown> = {}
const powerUser = looseSettings()

/**
 * 从**模型名**猜架构。
 *
 * 为什么不是看本作的 `provider`：那是个枚举（deepseek / openai /
 * siliconflow / openrouter / ollama / custom），里面根本没有 gemini ——
 * 玩家接的中转把 gemini 挂在 `custom` 下跑。真正决定上游行为的是
 * **模型名**（`gemini-4-argon-high` 这种），所以只能从名字认。
 *
 * 认错的代价：插件按错误的架构处理，行为和预期不符，而且不报错。
 */
function archOf(model: string): string {
  const m = (model || '').toLowerCase()
  if (/gemini|makersuite|bison|gemma|vertex/.test(m)) return 'makersuite'
  if (/claude|anthropic|sonnet|opus|haiku/.test(m)) return 'claude'
  if (/deepseek/.test(m)) return 'deepseek'
  return 'openai'
}

function currentModelName(): string {
  try {
    return useUIStore.getState().llm.narrativeModel || ''
  } catch {
    return ''
  }
}

/**
 * `oai_settings` 不能是纯空壳（2026-12）。
 *
 * 玩家截图里插件写着「当前模型：未读取到酒馆当前模型 / 判定依据：插件: 无 type」——
 * 它靠这个对象认模型架构（gemini / claude / openai），认不出来就不启用
 * 针对该架构的处理逻辑，然后一路报 `upstream_error`。
 *
 * 空壳给它的是 `{}`，`typeof` 是 object，它判断失败后静默降级。
 * 那种失败最难查：面板上一切正常，功能就是不起作用。
 *
 * 用 getter 而不是快照 —— 玩家在设置里换模型之后，插件应该跟着看到新的。
 */
function liveConfigSettings(): Record<string, unknown> {
  const target: Record<string, unknown> = {}
  return new Proxy(target, {
    get(t, key) {
      if (typeof key !== 'string') return undefined
      const model = currentModelName()
      // 酒馆把"当前模型名"放在这几格；不同版本读不同的，都填上。
      // 双马尾面板的 detectActiveModelName 读的是 `chatCompletionSettings.custom_model / google_model / ...`
      // （见 `chatCompletionSettings`），少一格它就显示「未读取到酒馆当前模型 / 未知架构」。
      if (
        key === 'openai_model' || key === 'model' || key === 'model_name'
        || key === 'custom_model' || key === 'google_model' || key === 'vertexai_model'
        || key === 'openrouter_model' || key === 'claude_model'
      ) return model
      if (key === 'main_api') return archOf(model) === 'makersuite' ? 'makersuite' : 'openai'
      if (key === 'chat_completion_source') return archOf(model)
      if (!(key in t)) t[key] = {}
      return t[key]
    },
    set(t, key, value) {
      if (typeof key === 'string') t[key] = value
      return true
    },
  })
}

const oaiSettings = liveConfigSettings()
const textGenSettings = looseSettings()

/** 取当前的对话历史，转成酒馆那套 `{is_user, name, mes}` 形状 */
function tavernChat(): Array<Record<string, unknown>> {
  try {
    const g = useGameStore.getState()
    const playerName = useSessionStore.getState().player?.name || g.playerName || 'User'
    // 酒馆里 `name2` 是"对面那个人"。本作一局里有十几个角色，
    // 取世界名当兜底 —— 插件拿它主要是为了显示，不会拿它做匹配。
    const charName = useSessionStore.getState().world?.title || 'Assistant'
    const history = g.history ?? []
    return history.map((m, i) => ({
      is_user: m.role === 'user',
      name: m.role === 'user' ? playerName : charName,
      mes: m.content,
      send_date: new Date(Date.now() - (history.length - i) * 60_000).toISOString(),
      extra: {},
    }))
  } catch {
    return []
  }
}

/** 取当前世界的角色，转成酒馆角色卡的形状（只填脚本真正会读的几个字段） */
function tavernCharacters(): Array<Record<string, unknown>> {
  try {
    const cards = useSessionStore.getState().world?.characters ?? []
    return cards.map((c, i) => ({
      name: c.name,
      description: c.description ?? '',
      personality: c.personality ?? '',
      scenario: '',
      first_mes: '',
      mes_example: '',
      avatar: 'none',
      chat: `${c.name} - dengxu`,
      // 酒馆里 characterId 是下标，插件常拿它去 `characters[characterId]`
      index: i,
    }))
  } catch {
    return []
  }
}

/**
 * 变量替换。酒馆预设与扩展都重度依赖它。
 *
 * 我们只实现**不需要额外数据**的那些 —— 时间、用户名、角色名、随机数。
 * `{{getvar::x}}` 这一类需要酒馆的变量系统，这里返回原文（不抛错），
 * 行为等价于"这个变量没设过"，是酒馆自己的默认值。
 */
export function substituteParams(input: string): string {
  if (typeof input !== 'string' || !input.includes('{{')) return input
  let playerName = 'User'
  let charName = 'Assistant'
  try {
    playerName = useSessionStore.getState().player?.name || useGameStore.getState().playerName || playerName
    charName = useSessionStore.getState().world?.title || charName
  } catch {
    /* 还没进游戏，用默认名 */
  }
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const table: Record<string, string> = {
    user: playerName,
    char: charName,
    persona: playerName,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    weekday: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()] ?? '',
    isotime: now.toISOString(),
    random: String(Math.random()),
    newline: '\n',
  }
  return input.replace(/\{\{([a-zA-Z_]+)(?:::[^}]*)?\}\}/g, (whole, key: string) => {
    const k = key.toLowerCase()
    return k in table ? table[k]! : whole
  })
}

export function getRequestHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json' }
}

function saveSettingsDebounced(): void {
  /* 插件设置本来就在内存里，本作的持久化管不到它们 —— 空实现即可 */
}

/** 弹一个最简的确认/输入框，够 `callGenericPopup` 的最小用法 */
function callGenericPopup(content: string, type?: number, _input?: string, _options?: unknown): Promise<unknown> {
  if (typeof window === 'undefined') return Promise.resolve(null)
  // type 2 = CONFIRM，type 3 = INPUT
  if (type === 2) return Promise.resolve(window.confirm(stripTags(content)))
  if (type === 3) return Promise.resolve(window.prompt(stripTags(content)) ?? null)
  window.alert(stripTags(content))
  return Promise.resolve(null)
}

function stripTags(html: string): string {
  return String(html).replace(/<[^>]*>/g, '').trim()
}

export const POPUP_TYPE = { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4 }

function buildContext(): Record<string, unknown> {
  return {
    // ── 对话与角色 ──
    get chat() { return tavernChat() },
    get characters() { return tavernCharacters() },
    get characterId() { return 0 },
    get name1() { return substituteParams('{{user}}') },
    get name2() { return substituteParams('{{char}}') },
    /*
      ⚠️ 这两个顶层字段是 2026-12 补的：插件日志里写着
      「当前模型：未读取到酒馆当前模型」——它先摸顶层，摸不到再摸 oai_settings。
      顶层没有就直接判定"未知架构"，后面的分支全不走。
    */
    get model() { return currentModelName() },
    get main_api() { return archOf(currentModelName()) === 'makersuite' ? 'makersuite' : 'openai' },
    /*
      双马尾面板（以及 request 之外的模型识别）走这一格，不是 oai_settings。
      没有它，面板永远显示「未读取到酒馆当前模型 / 未知架构」，按架构分支的
      策略（4N / 38F / 4A 等）也拿不到正确画像。
    */
    get chatCompletionSettings() { return oaiSettings },
    get chatMetadata() { return {} },
    get groups() { return [] },
    get groupId() { return null },

    // ── 设置 ──
    extensionSettings,
    extension_settings: extensionSettings,
    extensionPrompts,
    extension_prompts: extensionPrompts,
    powerUser,
    power_user: powerUser,
    oai_settings: oaiSettings,
    textgenerationwebui_settings: textGenSettings,

    // ── 事件 ──
    eventSource,
    eventTypes,
    event_types: eventTypes,
    emit: (name: string, ...args: unknown[]) => eventSource.emit(name, ...args),

    // ── 工具 ──
    libs,
    getRequestHeaders,
    substituteParams,
    saveSettingsDebounced,
    saveSettings: saveSettingsDebounced,
    saveChatDebounced: () => {},
    saveMetadata: () => {},
    callGenericPopup,
    POPUP_TYPE,
    renderExtensionTemplateAsync: async () => '',
    loadExtensionSettings: async () => {},
    setExtensionPrompt: () => {},
    getExtensionPrompt: () => '',
    toastr: {
      info: (m: string) => console.info('[plugin]', stripTags(m)),
      success: (m: string) => console.info('[plugin]', stripTags(m)),
      warning: (m: string) => console.warn('[plugin]', stripTags(m)),
      error: (m: string) => console.warn('[plugin]', stripTags(m)),
      clear: () => {},
    },

    // ── 生成（插件偶尔拿它自检，我们给个空字符串，别让它挂住） ──
    generate: async () => '',
    generateQuietPrompt: async () => '',
    generateRaw: async () => '',

    // ── 其它常被摸一下的字段 ──
    menuType: 0,
    onlineStatus: 'no_connection',
    Character: undefined,
    chatId: 'dengxu',
    getCurrentChatId: () => 'dengxu',
    isMobile: () => typeof window !== 'undefined' && window.innerWidth < 700,
  }
}

let installed = false
let ctx: Record<string, unknown> | null = null

/**
 * 装上 `window.SillyTavern`。重复调用是安全的（插件可能被多次重载）。
 */
export function installTavernShim(): void {
  if (installed || typeof window === 'undefined') return
  installed = true
  ctx = buildContext()

  const root = {
    getContext: () => ctx,
    libs,
    eventSource,
    eventTypes,
    event_types: eventTypes,
    getRequestHeaders,
    substituteParams,
    saveSettingsDebounced,
    POPUP_TYPE,
    callGenericPopup,
  }

  const w = window as unknown as Record<string, unknown>
  w.SillyTavern = root
  // 老脚本直接用裸全局。驼峰和下划线两套都挂 —— 酒馆自己两套都用过，
  // 脚本抄谁的都有，少一个就是一个 ReferenceError。
  w.eventSource = eventSource
  w.eventTypes = eventTypes
  w.event_types = eventTypes
  w.toastr = ctx.toastr
  w.substituteParams = substituteParams
  w.getRequestHeaders = getRequestHeaders
  if (typeof w.$ !== 'function') {
    // 最小 jQuery：`$(sel)` 选元素、`$(fn)` 当 DOMContentLoaded。
    // 不做链式 API —— 真需要的人会自己带库。
    w.$ = (arg: unknown) => {
      if (typeof arg === 'function') {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', arg as EventListener)
        else (arg as () => void)()
        return undefined
      }
      if (typeof arg === 'string') return document.querySelector(arg)
      return arg
    }
  }
}

/** 仅供测试 */
export function __resetTavernShim(): void {
  installed = false
  ctx = null
  handlers.clear()
}
