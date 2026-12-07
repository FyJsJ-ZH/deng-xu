import { useState, useEffect, useRef, useCallback, Suspense } from 'react'
import { ApiKeyModal } from '@/components/ApiKeyModal'
import { ChoicePanel } from '@/components/ChoicePanel'
import { StatusPanel } from '@/components/StatusPanel'
import { ChroniclePanel } from '@/components/ChroniclePanel'
import { GameMenuActions } from '@/components/GameMenuActions'
import { MobileTabBar, type MobileTab } from '@/components/MobileTabBar'
import { MobileSheet } from '@/components/MobileSheet'
import { useNavStore } from '@/stores/nav'
import { recordPlay } from '@/utils/recentPlays'
import { PortraitPanel } from '@/components/PortraitPanel'
import { InventoryPanel } from '@/components/InventoryPanel'
import { RelationshipPanel } from '@/components/RelationshipPanel'
import { DebugPanel } from '@/components/DebugPanel'
import { StatusBar } from '@/components/StatusBar'
import { ChapterOverlay } from '@/components/ChapterOverlay'
import { useGameStore, MAX_TURN_SNAPSHOTS, type TokenUsage, type PromptParts } from '@/stores/game'
import { useSessionStore } from '@/stores/session'
import { useUIStore } from '@/stores/ui'
import { useGameEngine } from '@/hooks/useGameEngine'
import { estimateCost, formatCost, priceSourceNote } from '@/utils/cost'
import { X, AlertTriangle, ChevronUp, ChevronDown, ScrollText, Sparkles } from 'lucide-react'
import { lazyWithRetry } from '@/utils/lazyWithRetry'
import { ChunkErrorBoundary } from '@/components/ChunkErrorBoundary'
import { SceneBackdrop } from '@/components/SceneBackdrop'
import { SideOracle } from '@/components/SideOracle'
import { MemoryLedgerPanel } from '@/components/MemoryLedgerPanel'
import { NarrativeControls } from '@/components/NarrativeControls'
import { RewindConfirm } from '@/components/RewindConfirm'

/**
 * 叙事区懒加载。
 * 它会把 react-markdown + rehype-raw 那一整块（284 KB）拉进来，
 * 而卡库首页完全用不到。拆出去后首屏的 index chunk 能压到安全线以下，
 * 进入游戏时再多取一块 —— 每块都小到能在超时前传完。
 */
const NarrativeView = lazyWithRetry(() =>
  import('@/components/NarrativeView').then(m => ({ default: m.NarrativeView }))
)

/**
 * 把用量渲染成给玩家看的一行字（C9）。
 *
 * 两个刻意的取舍：
 *  1. **token 数永远显示**，金额只在拿得到价目表时附在后面。单价会变（服务商调价、
 *     模型换代），把金额当主角迟早会出错 —— 而 token 数是客观发生的量。
 *  2. 估算值必须带 `约` 与明确标注。只有一部分端点会回 `usage`（流式响应里尤其少见），
 *     拿不到就按字符数估 —— 但**不能让玩家把估算当账单**。
 *
 * ⚠️ 金额走 `utils/cost.ts`，它按**服务商 + 模型 + 峰谷 + 缓存命中**折算，
 * 拿不到价目表时返回空串（只显示 token）。原先这里是三个写死的常量
 * （1 元/百万输入、2 元/百万输出），把输出低估了二到四倍，也不分服务商。
 */
function formatUsage(u: TokenUsage | null | undefined, provider: string, model: string): string {
  if (!u || (!u.promptTokens && !u.completionTokens)) return '—'
  const approx = u.estimated ? '约' : ''
  const tokens = `${approx}${u.promptTokens + u.completionTokens} tok`
  const money = formatCost(estimateCost(provider, model, u))
  /*
    ⚠️ 金额前面**永远**带 `≈`（2026-11 玩家对账：后台七分钱，这里显示四分）。
    折扣前的 token 数可能是估的，价目表也可能与服务商实际价有出入，
    峰谷还只按周末与钟点判断（法定节假日判不出来）。
    这么多个"不确定"叠起来，那个数字就不该长得像账单。
  */
  return money ? `${tokens} ≈${money}` : tokens
}

/**
 * 本局累计用量的**告警档位**（token）。
 *
 * 为什么要它：`replyLength` 1800 之后，一轮的输入（七层记忆 + 段级世界书 + 最近对话）
 * 加输出大约是五六千 token，二十轮就是十万。玩家在意的是"这一局我花了多少"，
 * 而工具条上只给了一个不会变色的数字 —— 涨到八十万和涨到八万，看起来一样。
 *
 * 阈值取的是**量级感**，不是账单：30 万（约三十多轮）开始提醒，80 万标红。
 */
const COST_WARN = { mid: 300_000, high: 800_000 }

/** 悬浮说明里补一句"现在这一档是什么意思"，让变色有解释 */
function costHint(tokens: number): string {
  if (tokens >= COST_WARN.high) return `\n⚠️ 已超过 ${(COST_WARN.high / 10000)} 万 token —— 按参考单价约几块钱，够开好几局新的了`
  if (tokens >= COST_WARN.mid) return `\n已超过 ${(COST_WARN.mid / 10000)} 万 token（约三十多轮的量）`
  return ''
}

/** 悬浮说明：把"这个数字是怎么来的"讲清楚，而不是只给一个数 */
function tokenTooltip(
  u: TokenUsage | null | undefined,
  label: string,
  provider: string,
  model: string,
  parts?: PromptParts | null,
): string {
  /*
    ── 输入构成的拆解（2026-11）──

    玩家问「我的世界书、卡、预设加起来根本没有十万，输入怎么会有 163 KB」。
    这一行就是答案：把输入拆成**世界书 / 历史 / 记忆 / 这一轮的行动**四块，
    谁是大头一眼看得出。字节数按 UTF-8 算 —— 中文一个字三字节，
    所以 5 万字在网关面板上会显示成 150 KB，这本身就是个容易误会的换算。
  */
  const breakdown = parts
    ? `\n输入构成：世界书+骨架 ${Math.round(parts.system / 100) / 10}k 字`
      + ` / 历史 ${Math.round(parts.history / 100) / 10}k 字`
      + ` / 记忆 ${Math.round(parts.memory / 100) / 10}k 字`
      /*
        贴尾段单独列出（2026-11）。它排在历史之后、正文之前，
        装的是"这一轮必须照做"的那几条：输出格式、预设的贴尾条目、加固层。
        玩家核对「我的格式要求进没进去」时看的就是这个数 ——
        他原话是「开了加固之后预设的首尾格式不见了」。
      */
      + ` / 贴尾 ${parts.tail ?? 0} 字`
      + (parts.prefill ? ' / 预填 开' : ' / 预填 关')
      + ` / 本轮行动 ${parts.user} 字`
      + `\n合计 ${Math.round(parts.total / 100) / 10}k 字符 ≈ ${(parts.bytes / 1024).toFixed(0)} KB（UTF-8，中文 1 字 = 3 字节）`
    : ''
  if (!u || (!u.promptTokens && !u.completionTokens)) {
    return `${label}：暂无记录${breakdown}`
  }
  const src = u.estimated
    ? '接口未返回 usage，数字按字符数估算（含思维链）—— 只能看个量级，别拿去对账'
    : '取自接口返回的 usage'
  const hit = u.cacheHitTokens
    ? `\n其中缓存命中 ${u.cacheHitTokens} tok（命中价比未命中便宜得多）`
    : ''
  return `${label}\n输入 ${u.promptTokens} tok / 输出 ${u.completionTokens} tok${hit}${breakdown}\n`
    + `${priceSourceNote(provider, model)}\n${src}\n金额是**按官方价目折算的参考值**，不是账单。`
}

/** 回溯可用的轮次上限（与 gameStore 保持同一个数字，只用于提示文案） */
const MAX_TURN_SNAPSHOTS_UI = MAX_TURN_SNAPSHOTS

/**
 * 游戏界面（**懒加载**）。
 *
 * ## 为什么它不在 App.tsx 里
 *
 * 2026-11 用户报「进入首页很卡，有时候刷新还会卡在无法访问界面」。
 * 量下来首屏要下 4 个模块、gzip 310 KB —— 其中 `index` 一个就 221 KB，
 * 因为它把**下面这十几块面板全部静态拉进了首屏**：
 * 状态栏、选择面板、编年史、物品、人物、台账、立绘面板、调试面板、
 * 手机底栏与抽屉、场景背景、旁路助手、回溯确认……
 *
 * 而主菜单（`StartScreen`）一个都用不到。这些代码只是"等着玩家开局"。
 *
 * 所以把整个游戏界面拆成这一块：主菜单只下主菜单，
 * 玩家真的点「开始故事」时再取这一包。代价是开局那一瞬多一次请求，
 * 换回来的是**每次打开站点**都少下 200 KB 左右。
 *
 * ⚠️ 这里**不要**再 import 任何 `StartScreen` 用得到的东西 ——
 * 一旦共用，Rollup 会把它提到主包，拆了等于没拆。
 */
export function GameShell() {
  const { history, resources, resourceDefs, playerName, location, lastUsage, sessionUsage, lastPromptParts } = useGameStore()
  const syncWorldDefs = useGameStore(s => s.syncWorldDefs)
  const { llm } = useUIStore()
  /*
    C9：快速模式开关。
    在这里订阅的是**布尔值**（选择器只返回 fastMode），所以切换它只会让 GameShell 重渲染一次；
    引擎侧按需读取 store 的此刻值，因此开启后**下一轮立刻生效**，不需要重挂引擎。
  */
  const fastMode = useUIStore(s => s.fastMode)
  const setFastMode = useUIStore(s => s.setFastMode)
  const world = useSessionStore(s => s.world)
  const {
    handleAction,
    retryLastAction,
    isProcessing,
    isAnalyzingData,
    currentOptions,
    streamingContent,
    streamingReasoning,
    streamFallback,
    debugDataInput,
    debugDataOutput,
    isInputAllowed,
    lastError,
    truncationWarning,
    clearTruncationWarning,
    rewindTurns,
    rewindOptions,
    rewindToTurn,
    restartOpening,
    canRestartOpening,
    retrySettlement,
    canRetrySettlement,
  } = useGameEngine()

  /*
    ── 这一轮已经等了多久（2026-12）──

    玩家截图里，出错的时刻界面只显示「本轮 —」—— 他不知道刚才等了 30 秒
    还是 3 分钟。而"等了多久"正是他判断"该继续等还是该关掉插件/换模型"
    的唯一依据。

    这个计数器不猜任何东西，就是秒表：`isProcessing` 一开就走，
    一关就归零。超过 45 秒变琥珀色 —— 那时已经比正常回合慢了一倍多。
  */
  const [waitSecs, setWaitSecs] = useState(0)
  useEffect(() => {
    if (!isProcessing) { setWaitSecs(0); return }
    const t0 = Date.now()
    setWaitSecs(0)
    const id = window.setInterval(() => {
      setWaitSecs(Math.round((Date.now() - t0) / 1000))
    }, 1000)
    return () => window.clearInterval(id)
  }, [isProcessing])

  /*
    手机浮层状态放在 ui store 里（见 stores/ui.ts 的说明）：
    useBackNavigation 需要订阅它才能给每个浮层压一条历史。
    否则打开抽屉后按返回会把整页退掉。
  */
  const isMobileMenuOpen = useUIStore(s => s.mobileMenuOpen)
  const setIsMobileMenuOpen = useUIStore(s => s.setMobileMenuOpen)
  /**
   * 思维链开关。
   *
   * 这个字段在 `LLMConfig` 里躺了好几轮，**从来没有任何地方读它** ——
   * 开关拨来拨去都没用，而流式思维链是无条件显示的。
   * 现在它同时管两件事：流式时显不显示、回复完成后要不要存进 history。
   * 关掉的人不占 localStorage（思维链一条动辄几千字）。
   */
  const showReasoning = useUIStore(s => s.llm.showReasoning)
  /** 本局累计 token（告警档位用，见 COST_WARN） */
  const sessionTokens = (sessionUsage?.promptTokens ?? 0) + (sessionUsage?.completionTokens ?? 0)
  /**
   * 右侧面板的页签。
   *
   * `ledger` 是「记忆台账」：好感双轨 / 地点树 / 物品台账。
   * 它和「物品与线索」不是一回事 —— 那个看的是 `WorldCard.items`（世界上这种物长什么样），
   * 这个看的是**这一局跑出来的状态**（他手上这一件现在在哪）。
   */
  const [rightPanelTab, setRightPanelTab] = useState<'inventory' | 'relationships' | 'ledger' | 'style'>('inventory')
  /**
   * 编年史浮层是否打开。
   *
   * 放在组件的 useState 而不是 ui store：本轮任务不动 stores/**。
   * 代价是 `useBackNavigation` 看不到它（它只订阅 ui store 里的那几个浮层），
   * 所以手机返回键不会关编年史 —— 组件自己补了 Esc 出口与显眼的关闭按钮。
   */
  const [isChronicleOpen, setIsChronicleOpen] = useState(false)
  /**
   * 旁路助手（只读的侧边神谕）。
   *
   * 和编年史一样放在 useState：`useBackNavigation` 只订阅 ui store 里的浮层，
   * 所以手机返回键不会关它 —— 组件自己给了遮罩点击与 ✕ 两个出口。
   */
  const [isOracleOpen, setIsOracleOpen] = useState(false)
  /**
   * 待确认的回溯（null = 没有）。
   *
   * 原来是一句 `window.confirm`，没有中间状态可存。换成自绘弹窗之后
   * 必须把"待确认的那一轮"落成 state —— 顺带解决了另一件事：
   * 弹窗开着的时候下拉框已经被选走了，state 里留着原文，
   * 玩家点「复制」之后还能再点一次「确定」。
   */
  const [pendingRewind, setPendingRewind] = useState<{ turn: number; action: string } | null>(null)
  /**
   * 「回到开局」还原之后、第一幕还没生成之前的**中间态**（2026-11）。
   *
   * 为什么要有这个状态：`restartOpening()` 不再顺手调模型（理由见它的注释 ——
   * 玩家要的是"回到开局"，不是"立刻花钱生成一版新的第一幕"）。
   * 于是历史被清空、数值回到开局前，而界面必须给出一个明确的下一步，
   * 否则就是一片空白、只有一个自己不会动的输入框。
   *
   * 这个状态下右栏的「文风与预设」正好可以调 —— 改动下一轮生效，
   * 而"下一轮"就是即将生成的第一幕。这是这条路最大的价值。
   */
  const [pendingOpening, setPendingOpening] = useState(false)
  /**
   * 错误横幅是否展开。
   * 默认收起（显示两行），因为服务商原始报错很长，全量铺开在手机上要吃掉 5 行。
   */
  const [errExpanded, setErrExpanded] = useState(false)
  /**
   * 手机端当前打开的面板抽屉；null = 都关着。
   *
   * 原先这个状态只有"全屏菜单"在消费，底栏改了它却没人渲染内容，
   * 于是点底栏什么都不出现（玩家反馈「底栏无效」）。
   * 现在它直接驱动 MobileSheet。
   */
  const mobileTab = useUIStore(s => s.mobileSheet) as MobileTab | null
  const setMobileTab = useUIStore(s => s.setMobileSheet) as (t: MobileTab | null) => void

  const hasInitialized = useRef(false)

  /*
    ⚠️ **不要**在这里再调一次 `useBackNavigation()`。
    `App` 已经挂了一份，而那个 hook 判断"浮层刚打开"用的是各自实例里的
    `prevOverlayRef` —— 两份实例会各 push 一条历史，抽屉按一次返回关不掉。
    历史哨兵是**整个页面**级别的，一份就够；App 一直在，主菜单与游戏都覆盖得到。
  */

  /**
   * 开局状态的层级兜底。
   *
   * 正常流程里 `StartScreen.handleLaunch` 会 push 一个 `game` 层级。
   * 但**断点续玩**（刷新后从存档恢复）不会走那条路 —— 那时
   * `isGameStarted` 已经是 true，层级却停在 menu，
   * 于是返回键会以为"已经在主菜单"而要求按两次退出，
   * 玩家在游戏里第一次按返回就被要求"再按一次退出"，很困惑。
   */
  useEffect(() => {
    if (useNavStore.getState().view.name !== 'game') {
      useNavStore.getState().push({ name: 'game' })
    }
  }, [])

  /** 打开浮层。历史哨兵由 useBackNavigation 统一维护，这里只管状态 */
  const openOverlay = useCallback((next: { tab?: MobileTab | null; menu?: boolean }) => {
    if (next.tab !== undefined) setMobileTab(next.tab)
    if (next.menu !== undefined) setIsMobileMenuOpen(next.menu)
  }, [])

  const closeOverlay = useCallback(() => {
    setMobileTab(null)
    setIsMobileMenuOpen(false)
  }, [])

  // 会话切换（换了世界卡）时允许重新初始化
  useEffect(() => {
    hasInitialized.current = false
  }, [world?.id])

  /**
   * 世界卡的定义变了就同步进来（B5：世界状态与世界卡分离）。
   *
   * `gameStore` 里的 `attributeDefs` / `resourceDefs` 原先只在开局那一刻拷一份，
   * 之后是**冻结的快照** —— 玩家在卡片编辑器里给世界加了一个属性，
   * 正在进行的这一局看不到它，必须重开一局才生效。
   *
   * 现在真源明确是 `session.world`，那两个字段只是渲染与结算用的缓存。
   * 这里盯着世界卡对象：**它在编辑器里被改动时就会触发**（对象引用变了），
   * 于是新属性立刻出现在状态栏里。
   */
  useEffect(() => {
    if (!world) return
    syncWorldDefs(world)
  }, [world, syncWorldDefs])

  /**
   * 记录「最近玩过」。
   *
   * 只在**每轮叙事结束后**写一次 —— 不是每次渲染都写，
   * 否则会疯狂访问 localStorage。
   * 放在这里而不是引擎里：引擎不关心"历史列表"这种事，
   * 而且这样世界卡被删掉后记录仍在（条目会标灰）。
   */
  useEffect(() => {
    if (!world) return
    recordPlay({
      worldId: world.id,
      title: world.title,
      playerName,
      turns: history.length,
      location: location || '',
    })
  }, [world, playerName, history.length, location])

  /*
    换了 API key 之后允许重试首轮。

    ⚠️ **必须躲开「重开本局」的中间态**（2026-11 实测踩到，而且很难看）。

    这个 effect 会在 `history` 变成 0 的那一刻把 `hasInitialized` 放回 false ——
    那是为了"配好 key 后重试一次"。但"重开本局"恰恰也会把历史清成 0，
    于是两个 effect 在**同一轮渲染**里先后跑：这个先把闸门打开，
    下面那个立刻自动生成第一幕。

    现象：玩家点了「重开本局」，还没来得及去右栏换文风，第一幕已经自己开演了，
    钱也花了 —— 而设计上这一步应该由他按「▶ 生成第一幕」来决定。

    `pendingOpening` 就是"正等着玩家自己点"的那个状态，看到它就什么都不做。
  */
  useEffect(() => {
    if (pendingOpening) return
    if (llm.apiKey && history.length === 0) {
      hasInitialized.current = false
    }
  }, [llm.apiKey, history.length, pendingOpening])

  // 开始游戏后如果还没有历史，触发生成第一幕
  useEffect(() => {
    const ready = llm.apiKey || llm.provider === 'ollama'
    if (pendingOpening) return
    if (history.length === 0 && !isProcessing && !hasInitialized.current && ready) {
      hasInitialized.current = true
      handleAction('init', '开始故事').catch(() => {
        console.error('Initialization failed.')
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [history.length, isProcessing, llm.apiKey, llm.provider, pendingOpening])

  /*
    ⚠️ 必须把 `reasoning` 一起带上（2026-11）。

    原先这里只挑 `role` 与 `content`，于是思维链**只在流式过程中存在** ——
    正文一流完，消息变成 history 里的一条记录，渲染层就拿不到它了，
    玩家看到的是「思维链闪一下就没了」。
  */
  const narrativeMessages = history
    .filter(h => h.role === 'assistant' || h.role === 'user' || h.role === 'system')
    .map(h => ({ role: h.role, content: h.content, reasoning: h.reasoning }))

  // 主界面顶部资源速览：只取前三个资源，避免自定义资源过多时挤爆
  const quickResources = resourceDefs.slice(0, 3)

  return (
    <div className="flex h-screen h-[100dvh] w-full bg-background text-text-primary overflow-hidden relative">
      <div className="absolute inset-0 bg-neutral-900 opacity-[0.03] pointer-events-none z-0 mix-blend-overlay" />
      <div className="absolute inset-0 bg-radial-gradient from-transparent via-background/50 to-background pointer-events-none z-0" />

      <ApiKeyModal />
      {/* 全身立绘面板（点角色头像打开） */}
      <PortraitPanel />

      {/*
        回溯确认。z-[80]：要压住立绘面板（z-50）与手机抽屉，
        但没有必要压住 GlobalToast（z-[95]）——「已复制」那个提示得看得见。
      */}
      {pendingRewind && (
        <RewindConfirm
          turn={pendingRewind.turn}
          action={pendingRewind.action}
          onCancel={() => setPendingRewind(null)}
          onConfirm={() => {
            const t = pendingRewind.turn
            setPendingRewind(null)
            // turn 0 = 重开本局（还原/重建开局，第一幕由玩家自己决定什么时候生成）
            if (t === 0) {
              /*
                ⚠️ 这两行必须在**调用之前**（2026-11 实测踩到）。

                `restartOpening()` 内是同步改 store 的：历史被清成 0 条那一刻，
                下面那个「history 为空就自动开演」的 effect 会立刻命中 ——
                而这个 effect 只认 `hasInitialized` 这个 ref。
                它原本写在 `.then()` 里，可 `.then` 是微任务，effect 已经跑完了。
                结果：玩家点了「重开本局」，还没来得及去调文风，第一幕自己开演了，
                钱也花了。

                先设 ref 就等于先把闸门拉下来，之后无论渲染多少次都不会自动生成。
                失败时再把它放回去。
              */
              hasInitialized.current = true
              setPendingOpening(true)
              void restartOpening().then((ok: boolean) => {
                if (!ok) {
                  hasInitialized.current = false
                  setPendingOpening(false)
                  useUIStore.getState().setStatusMessage('这一局没有可重建的会话配置，回不到开局')
                }
              })
              return
            }
            /*
              失败提示交给引擎：它能分清"没有快照"和"正文已不在历史里"，
              而这里只知道失败。原先这里硬写一句「快照已经不在了」，
              在"快照其实在、只是历史被归档裁过"的情况下就是错的 ——
              玩家会以为功能坏了（他确实这么报了）。
            */
            void rewindToTurn(t)
          }}
        />
      )}

      {/* 编年史浮层：桌面从左侧面板进，手机从「更多」菜单进 */}
      <ChroniclePanel open={isChronicleOpen} onClose={() => setIsChronicleOpen(false)} />

      {/* 旁路助手：只读的侧边窗口，不写回存档 */}
      <SideOracle open={isOracleOpen} onClose={() => setIsOracleOpen(false)} />

      {/* Desktop Left Panel (Status) */}
      <aside className="hidden md:block w-64 flex-shrink-0 z-10 relative border-r border-text-muted/30">
        <StatusPanel onOpenChronicle={() => setIsChronicleOpen(true)} />
      </aside>

      {/* Main Game Area */}
      <main className="flex-1 flex flex-col min-w-0 relative z-10">
        <ChapterOverlay />
        <StatusBar />

        {/*
          ── 成本 / 快速模式 / 回溯 工具条（C9 + B8）──

          为什么挤在最窄的一条里，还要默认收起用法说明：
          它是**辅助信息**，不是叙事的一部分。玩家主要想看故事，
          所以这一条的高度必须可控 —— 详细代价写在 title 与展开的提示里，
          而不是常驻铺开。
        */}
        <div className="flex items-center gap-2 px-3 py-1 text-[10px] font-mono text-text-muted border-b border-text-muted/20 flex-wrap">
          <span title={tokenTooltip(lastUsage, '上一轮（叙事 + 数据结算两次调用；下面是叙事那一次的输入构成）', llm.provider, llm.narrativeModel, lastPromptParts)}>
            本轮 <span className="text-text-secondary">{formatUsage(lastUsage, llm.provider, llm.narrativeModel)}</span>
            {/*
              **单独把"输出"拎出来显示**（2026-11）。

              玩家报「字数还是不到 1000」时，唯一能自己判断的是这件事：
              1800 汉字大约 2700 token。如果这里显示 `出 1.2k`，
              那就是被 token 上限切断了；显示 `出 2.7k` 才说明模型自己写短。
              只看总数（输入+输出）判断不出来 —— 输入那边本来就有七八千。
            */}
            {lastUsage && lastUsage.completionTokens > 0 && (
              <span className={`ml-1 ${lastUsage.completionTokens < 2000 ? 'text-amber-400' : 'text-text-muted'}`}
                title="这一轮模型实际输出的 token。1800 汉字约 2700 —— 明显少于这个数就是被上限切断了">
                （出 {(lastUsage.completionTokens / 1000).toFixed(1)}k）
              </span>
            )}
          </span>
          <span className="opacity-40">|</span>
          {/*
            等待计时。放在这一条里而不是叙事区：它属于"这一轮的成本/状态"，
            和上面那两个数字是同一类信息。

            45 秒变琥珀、90 秒加一句人话 —— 那两个门槛来自实测：
            正常回合 10~40 秒，超过 90 秒基本就是上游卡住了（或者首字迟迟不来）。
          */}
          {isProcessing && (
            <>
              <span
                className={
                  waitSecs >= 90 ? 'text-red-400'
                    : waitSecs >= 45 ? 'text-amber-400'
                      : 'text-text-secondary'
                }
                title="这一轮从发出到现在的时间。超过 90 秒通常意味着上游没在吐字。"
              >
                等待 {waitSecs}s
                {waitSecs >= 90 && '（上游可能卡住了）'}
              </span>
              {/*
                为什么这一轮的字不是一个个蹦出来的（2026-12）。

                玩家报「有时候流式失效」—— 他看得见现象，但界面上一句话都没有，
                只能怀疑是不是坏了。这里说清：上一轮流式断了，正在用整段返回，
                过一会儿会自己重新试流式（冷却 30 秒 / 2 分钟 / 10 分钟三档）。
              */}
              {streamFallback && (
                <span
                  className="text-amber-400"
                  title="上一轮流式连接断了，这一轮改用整段返回（字会一次性出现）。过一会儿会自动重新试流式。"
                >
                  非流式
                </span>
              )}
              <span className="opacity-40">|</span>
            </>
          )}
          <span
            className="cursor-pointer hover:text-text-secondary"
            title={`${tokenTooltip(sessionUsage, '本局累计（从开局算起，刷新后仍然保留）', llm.provider, llm.narrativeModel)}${costHint(sessionTokens)}\n点击清零重新统计`}
            onClick={() => useGameStore.getState().resetSessionUsage()}
          >
            累计 <span className={sessionTokens >= COST_WARN.high ? 'text-accent-grail font-bold' : sessionTokens >= COST_WARN.mid ? 'text-amber-400' : 'text-text-secondary'}>{formatUsage(sessionUsage, llm.provider, llm.narrativeModel)}</span>
            {sessionTokens >= COST_WARN.high && <span className="text-accent-grail ml-1">（花得有点多了）</span>}
          </span>

          <span className="opacity-40">|</span>
          {/*
            快速模式。代价必须写在这里 —— "数值不再更新"是玩家不看提示
            绝对猜不到的事（他会以为是 bug），而不是能自己发现的体验差异。
          */}
          <label
            className="flex items-center gap-1 cursor-pointer select-none"
            title={'开启后跳过「数据结算」这一步：每轮只调用一次模型，更快更省。\n代价：属性 / 资源 / 物品 / 人物关系 / 结局选项都不再更新，只出剧情。'}
          >
            <input
              type="checkbox"
              checked={fastMode}
              onChange={e => setFastMode(e.target.checked)}
              className="accent-current"
            />
            快速模式
            {fastMode && <span className="text-amber-400">（数值与状态不再更新）</span>}
          </label>

          <span className="opacity-40">|</span>
          {/*
            旁路助手。放在这条工具条里而不是做成一个大按钮：
            它是**辅助**，主要叙事区不该被它占地方。
            title 里要说清"只读"——否则玩家会以为它会改存档。
          */}
          <button
            onClick={() => setIsOracleOpen(true)}
            className="flex items-center gap-1 hover:text-accent-lantern"
            title={'开一个只读的旁路助手：问剧情、改文字、查设定。\n它只读你最近的对话与世界书，不会写进存档，也不会推进剧情。'}
          >
            <Sparkles size={10} />
            旁路助手
          </button>

          {/*
            回溯（B8）。只在**真的攒过快照**时出现：开局第一轮还没结束，
            列一个空下拉只会让人以为功能坏了。

            ⚠️ 选项里必须带**那一轮玩家干了什么**（`rewindOptions`）。
            原先只列「第 N 轮结束时」，而 `history` 里根本不含玩家的输入
            （只有叙事与状态变更），于是玩家面对一串编号完全想不起当时做过什么，
            也就无从判断该退回哪一轮 —— 这是"回溯"这个功能最实际的用法障碍。
          */}
          {/*
            ⚠️ 显示条件是「有轮次快照**或者**有开局快照」。
            刚开局那一轮还没跑完时 `rewindTurns` 是空的，但此时恰恰最需要
            「回到开局」—— 第一幕正是不满意的时候。
          */}
          {(rewindTurns.length > 0 || canRestartOpening) && (
            <>
              <span className="opacity-40">|</span>
              <select
                className="bg-transparent border border-text-muted/30 rounded px-1 py-[1px] text-[10px] font-mono text-text-muted hover:text-text-primary disabled:opacity-40 max-w-[16rem]"
                value=""
                disabled={isProcessing}
                title={`回到某一轮结束时：叙事历史、三层记忆、数值（属性/资源/物品/关系/时间）都会一起回滚，之后发生的事全部作废。\n可回滚的轮次：${rewindTurns.join('、') || '（暂无）'}（更早的轮次已超出快照上限 ${MAX_TURN_SNAPSHOTS_UI}）\n下拉里显示的是**那一轮你输入的行动**。\n\n「重开本局」会按同一套配置（世界卡 / 主角 / 背景 / 属性点 / 在场角色）清空这一局，回到第一幕之前 —— 不会立刻生成，什么时候开始由你决定。`}
                onChange={e => {
                  const raw = e.target.value
                  if (!raw) return
                  if (raw === 'opening') {
                    /*
                      回到开局。没有"那一轮的行动"可抄，所以 action 放一段说明，
                      确认框会按 turn 0 渲染成另一种文案（见 RewindConfirm）。
                    */
                    setPendingRewind({
                      turn: 0,
                      action: '重开本局：世界卡、主角档案、背景选择、属性点、'
                        + '开局物品与在场角色都保持不动，只把这一局讲过的所有轮次、'
                        + '数值变化与关系记忆一起清掉，回到第一幕生成之前。'
                        + '（不会立刻生成第一幕，你可以先调好文风与预设）',
                    })
                    return
                  }
                  const t = Number(raw)
                  if (!t) return
                  const opt = rewindOptions.find(o => o.turn === t)
                  /*
                    回溯是**破坏性**的（之后所有轮次作废），所以先把这一轮的
                    玩家行动原文摆出来让他确认 —— 这既是"查看上一轮输入"，
                    也是防止点错一行就毁掉几十轮。

                    2026-11 第二十二轮：这里从 `window.confirm` 换成了自绘弹窗
                    （`RewindConfirm`）。原生对话框在手机上选不中、也复制不了文字，
                    而回溯最真实的用法就是"把那一轮的行动抄出来，改两个字再走一遍"。
                    原生框逼着玩家关掉弹窗、翻回去、用眼睛重敲一遍 ——
                    而那段文字早被后几轮顶出屏幕了。
                  */
                  setPendingRewind({ turn: t, action: opt?.full || '' })
                }}
              >
                <option value="">回到第…轮</option>
                {canRestartOpening && <option value="opening">↺ 重开本局（配置不动，重新生成第一幕）</option>}
                {[...rewindOptions].reverse().map(o => (
                  <option key={o.turn} value={o.turn}>
                    第 {o.turn} 轮 · {o.action}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>

        {/*
          Mobile Header。
          去掉了右上角的汉堡按钮：它和底栏的「更多」是同一个入口，
          两个入口摆在屏幕上显得杂乱；资源速览保留，因为它要常驻可见。
        */}
        <header className="md:hidden h-14 border-b border-text-muted/30 flex items-center px-4 justify-between bg-surface/80 backdrop-blur z-20">
          <span className="font-serif text-accent-lantern font-bold truncate max-w-[9rem]">
            {world?.title || '冒险'}
          </span>
          <div className="flex gap-3 text-xs font-mono text-text-secondary">
            {quickResources.map(def => (
              <span key={def.id} title={def.name} style={{ color: def.color }}>
                {resources[def.id] ?? 0}
              </span>
            ))}
          </div>
        </header>

        {/*
          「更多」菜单。
          只放**设置类**操作 —— 状态/物品/人物三个面板已经由底栏的
          MobileSheet 抽屉承担，这里再放一套页签就是重复入口，
          玩家会不知道该点哪个。
        */}
        {isMobileMenuOpen && (
          /*
            ⚠️ 背景是**不透明**的（2026-12 改）。

            原来是 `bg-background/95` —— 差 5% 谁也看不出来，直到菜单里
            多了「当前世界 / 存档槽」这几块，空白区域变大，底下叙事正文的
            浅色字就从那 5% 里透上来。玩家截图里的现象是"两层文字叠在一起"，
            看起来像渲染 bug，其实是遮罩没盖死。

            全屏设置面板没有"保留上下文"的需求，那就别留缝。
          */
          <div className="md:hidden fixed inset-0 bg-background z-50 flex flex-col animate-fade-in">
            <div className="h-14 border-b border-text-muted/30 flex items-center px-4 justify-between bg-surface/80 backdrop-blur">
              <span className="font-serif text-accent-lantern font-bold">菜单</span>
              <button
                onClick={closeOverlay}
                className="p-2 hover:bg-text-muted/20 rounded text-text-muted hover:text-text-primary"
                aria-label="关闭菜单"
              >
                <X size={24} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto overscroll-contain p-4 pb-10">
              {/*
                文风与预设（2026-11）。
                玩家要的是「写顺了手感的时候随手换一支笔」，而原先的入口只在
                主菜单「叙事预设」那一屏 —— 得退到标题、改完、再重开，正好打断那一刻。
                从「更多」进而不是上底栏：底栏四个入口是走查钉住的，且这不是每轮都点的动作。
              */}
              {/*
                ⚠️ 这里**不能**用 `closeOverlay()`。

                `closeOverlay` 会同时做两件事：关菜单 + 把 `mobileTab` 设回 null。
                而这一格要的就是"关菜单、开抽屉" —— 写成
                `setMobileTab('style'); closeOverlay()` 的话，后半句立刻把自己刚设的
                那个 tab 又清掉，玩家看到的是"点了一下，菜单关了，什么都没出来"。

                （这个 bug 我在 2026-11 交付时没验过就推了，玩家一次点中。
                  编年史那格用 closeOverlay 是对的 —— 它开的是独立 state，不吃 mobileTab。）
              */}
              <button
                onClick={() => { setIsMobileMenuOpen(false); setMobileTab('style') }}
                className="w-full mb-3 flex items-center justify-center gap-2 p-2.5 text-sm text-text-secondary hover:text-accent-lantern hover:bg-accent-lantern/10 border border-text-muted/30 hover:border-accent-lantern/40 rounded transition-all"
              >
                <Sparkles size={15} />
                <span>文风与预设</span>
              </button>
              <button
                onClick={() => { setIsChronicleOpen(true); closeOverlay() }}
                className="w-full mb-3 flex items-center justify-center gap-2 p-2.5 text-sm text-text-secondary hover:text-accent-lantern hover:bg-accent-lantern/10 border border-text-muted/30 hover:border-accent-lantern/40 rounded transition-all"
              >
                <ScrollText size={15} />
                <span>编年史</span>
              </button>
              <GameMenuActions />
            </div>
          </div>
        )}

        {/*
          截断提示。
          与错误条分开：这一轮是**成功生成**的，只是可能没写完 ——
          用琥珀色警告而不是红色错误，并且可以关掉（玩家可能觉得这段没问题）。
        */}
        {truncationWarning && !lastError && (
          <div className="flex items-start gap-2 px-4 py-2 text-xs bg-amber-900/20 border-b border-amber-900/40 text-amber-300">
            <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
            <span className="leading-relaxed flex-1 min-w-0">
              {truncationWarning}
            </span>
            <button
              onClick={() => retryLastAction()}
              disabled={isProcessing}
              className="shrink-0 px-2 py-0.5 text-[10px] border border-amber-400/40 rounded hover:bg-amber-500/15 transition-colors disabled:opacity-40"
            >
              {isProcessing ? '处理中…' : '重新生成'}
            </button>
            <button
              onClick={() => clearTruncationWarning()}
              className="shrink-0 p-0.5 text-amber-400/70 hover:text-amber-200 transition-colors"
              title="忽略"
            >
              <X size={12} />
            </button>
          </div>
        )}

        {/*
          错误提示。
          ⚠️ **手机上必须默认截断**：服务商的原始报错很长
          （"Authentication Fails, Your api key: **** is invalid (request_id: 8c67da0f-…)"
          ＋ 中文建议），全量铺开会占掉 5 行、把叙事区顶下去 ——
          而玩家此刻只需要知道"出错了、点重试"。
          所以：默认收成两行，点一下才展开全文。
        */}
        {lastError && (
          <div className="flex items-start gap-2 px-4 py-2 text-xs bg-red-900/20 border-b border-red-900/40 text-red-300">
            <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
            <div
              onClick={() => setErrExpanded(v => !v)}
              className={`leading-relaxed flex-1 min-w-0 cursor-pointer ${errExpanded ? '' : 'line-clamp-2'}`}
              title={errExpanded ? '点击收起' : '点击展开全文'}
            >
              {lastError}
            </div>
            {lastError.length > 60 && (
              <button
                onClick={() => setErrExpanded(v => !v)}
                className="shrink-0 p-0.5 text-red-400/70 hover:text-red-200 transition-colors"
                aria-label={errExpanded ? '收起错误详情' : '展开错误详情'}
              >
                {errExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            )}
            {/*
              加一个重试出口。
              之前这里只有文字：生成失败后玩家知道了原因，却没有任何可点的动作 ——
              只能自己重新输入一遍行动。而 retryLastAction 早就存在、只是没接到这里。
            */}
            <button
              onClick={() => retryLastAction()}
              disabled={isProcessing}
              className="shrink-0 px-2 py-0.5 text-[10px] border border-red-400/40 rounded hover:bg-red-500/15 transition-colors disabled:opacity-40"
            >
              {isProcessing ? '处理中…' : '重试'}
            </button>
          </div>
        )}

        {/* Narrative Scroll Area */}
        <div className="flex-1 relative min-h-0 overflow-hidden">
          {/*
            场景背景放在**这个不滚动**的容器里，它才有真实高度。
            （放进 NarrativeView 的滚动容器里会被 h-0 压成 0 高，等于没画 —— 踩过一次。）
          */}
          <SceneBackdrop />
          <ChunkErrorBoundary label="叙事区加载失败">
            <Suspense
              fallback={
                <div className="h-full flex items-center justify-center text-xs text-text-muted font-mono">
                  正在载入叙事区…
                </div>
              }
            >
              <NarrativeView
                messages={narrativeMessages}
                isTyping={isProcessing}
                isAnalyzingData={isAnalyzingData}
                streamingContent={streamingContent}
                streamingReasoning={streamingReasoning}
                showReasoning={showReasoning}
              />
            </Suspense>
          </ChunkErrorBoundary>
        </div>

        {/*
          「回到开局」之后的开场卡（2026-11）。

          这一段只在那个中间态出现：历史已清空、数值已回到开局前、
          但第一幕还没生成。放在这里而不是做成全屏遮罩 ——
          玩家要能一边看这条提示、一边去右栏翻「文风与预设」。
        */}
        {pendingOpening && history.length === 0 && !isProcessing && (
          <div className="flex-shrink-0 z-10 px-4 pb-2 pt-1">
            <div className="max-w-xl mx-auto rounded-lg border border-accent-lantern/40 bg-surface/90 backdrop-blur px-4 py-3">
              <p className="text-xs font-serif text-text-secondary leading-relaxed">
                已回到开局。世界卡、主角档案、背景、属性点、开局物品与在场角色都还是原来那套。
              </p>
              <p className="mt-1 text-[11px] text-text-muted leading-relaxed">
                想换文风或叙事预设，先去右栏「笔」里改 —— 改动下一轮生效，也就是即将开始的第一幕。
              </p>
              <div className="mt-3 flex items-center gap-2 flex-wrap">
                <button
                  onClick={() => {
                    setPendingOpening(false)
                    hasInitialized.current = true
                    void handleAction('init', '开始故事').catch(() => {})
                  }}
                  className="px-4 py-1.5 text-sm font-serif border border-accent-lantern/60 text-accent-lantern rounded hover:bg-accent-lantern/10 transition-colors"
                >
                  ▶ 生成第一幕
                </button>
                <span className="text-[10px] text-text-muted font-mono">
                  或者直接在下面输入你自己的开场方式
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Choice Area */}
        <div className="flex-shrink-0 z-10 bg-background relative">
          {/*
            ── 这两个按钮为什么改成正常流，不再 `absolute -top-10` ──

            2026-12 玩家截图：「重新生成和结算都消失了」，而错误条上明明写着
            "点上面那个「只重试结算」"。

            两个原因叠在一起：

            1. **条件**写的是 `history.length > 1`。第一幕结算失败时 history
               只有一条 assistant —— 条件不成立，两个按钮一起不见。
               而第一幕恰恰是最容易结算失败的时候。
            2. **定位**是 `absolute -top-10`，相对 Choice Area 这个容器。
               结算失败时没有 options，ChoicePanel 几乎不占高度，
               按钮就被顶到正文区上方、滚出视野。

            所以：条件放宽到"有 assistant 消息就行"，定位改成正常流。
            占一行高度，换它永远点得到 —— 这两个按钮是失败之后的唯一出路。
          */}
          {!isProcessing && history.some(h => h.role === 'assistant') && (
            <div
              className="flex items-center justify-end gap-1.5 px-4 pt-2"
              /*
                这两个 data 属性是给走查用的：按钮"在不在"和"该不该在"
                是两件事，混在一起排查时只能靠猜。`canRetry` 直接照出
                hook 里那个状态 —— 之前「只重试结算」不出现，就是因为
                它在重挂之后丢了，而 DOM 上只表现为按钮不存在。
              */
              data-turn-actions="1"
              data-can-retry={canRetrySettlement ? '1' : '0'}
            >
              {/*
                ── 只重试结算 ──

                和「重新生成」并排，但做的是完全不同的事：
                那个会重新写一遍正文，这个只补数值 —— 正文一个字都不动。

                为什么需要分开：结算失败时一直提示"点重试会重跑结算"，
                而重试其实是重新生成。等了三分钟的正文，为了补一次数值
                再赌一次生成，很不划算，新正文还可能不如原来那段。
              */}
              {canRetrySettlement && (
                <button
                  onClick={() => { void retrySettlement() }}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-mono text-accent-lantern border border-accent-lantern/50 hover:bg-accent-lantern/10 rounded bg-background/80 backdrop-blur transition-all"
                  title="只重跑数据结算（数值/物品/关系/选项），这一段正文不动"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3v18h18" /><path d="M7 15l4-4 4 3 5-6" /></svg>
                  只重试结算
                </button>
              )}
              <button
                onClick={retryLastAction}
                className="flex items-center gap-2 px-3 py-1.5 text-xs font-mono text-text-muted hover:text-accent-lantern border border-text-muted/30 hover:border-accent-lantern/50 rounded bg-background/80 backdrop-blur transition-all"
                title="重新生成本次回应（会重写这一段正文）"
              >
                <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path d="M3 3v5h5" /><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" /><path d="M16 16h5v5" /></svg>
                重新生成
              </button>
            </div>
          )}

          <ChoicePanel
            options={currentOptions}
            attributes={world?.attributes}
            disabled={isProcessing}
            isInputAllowed={isInputAllowed}
            onCustomAction={(text) => handleAction('custom_action', text)}
            onSelect={(id) => {
              const opt = currentOptions.find((o: any) => o.id === id)
              /*
                ⚠️ 这里**不**再加性相。
                选项的性相加成早在 `useGameEngine.handleAction` 里就做了
                （搜索「选项自带的风格标签」），而且放在那里才对：
                重试、回放、撤回都走同一条路，不会重一次加一次。
                我一度在这里又加了一遍，实测点一下「灯」涨了 2 点。
              */
              handleAction(id, opt?.text || id)
            }}
          />
        </div>

        {/*
          手机端底部标签栏。
          之前要切"物品/人物"必须先点右上角打开全屏菜单 —— 每看一次背包
          就损失一次与叙事区的视线连接，来回两步。改成常驻底栏一键直达。
          「更多」里放频率低的操作（模型设置 / 返回标题 / 素材署名）。
        */}
        <MobileTabBar
          tab={mobileTab}
          onTab={t => {
            // 再点一次已打开的页签 → 收起（符合移动端惯例）
            if (mobileTab === t) closeOverlay()
            else openOverlay({ tab: t, menu: false })
          }}
          onOpenMore={() => {
            if (isMobileMenuOpen) closeOverlay()
            else openOverlay({ menu: true, tab: null })
          }}
          moreActive={isMobileMenuOpen}
        />
      </main>

      {/*
        手机端面板抽屉：底栏点哪个就弹哪个。
        `bottom` 是底栏自己上报的高度（CSS 变量 --dx-tabbar-h），
        所以抽屉与遮罩都**不会盖住底栏** —— 底栏始终可点，
        玩家可以在三个面板之间直接切换，不用先关再开。
      */}
      {mobileTab && (
        <MobileSheet
          tab={mobileTab}
          onClose={closeOverlay}
        />
      )}

      {/* Desktop Right Panel */}
      <aside className="hidden md:flex flex-col w-72 flex-shrink-0 z-10 border-l border-text-muted/30 bg-surface/30">
        <div className="flex border-b border-text-muted/30">
          <button
            onClick={() => setRightPanelTab('inventory')}
            className={`flex-1 py-2 text-xs font-medium uppercase tracking-wider transition-colors ${rightPanelTab === 'inventory' ? 'bg-background text-accent-lantern border-b-2 border-accent-lantern' : 'text-text-muted hover:text-text-primary'}`}
          >
            物品与线索
          </button>
          <button
            onClick={() => setRightPanelTab('relationships')}
            className={`flex-1 py-2 text-xs font-medium uppercase tracking-wider transition-colors ${rightPanelTab === 'relationships' ? 'bg-background text-accent-grail border-b-2 border-accent-grail' : 'text-text-muted hover:text-text-primary'}`}
          >
            人物
          </button>
          <button
            onClick={() => setRightPanelTab('ledger')}
            className={`flex-1 py-2 text-xs font-medium uppercase tracking-wider transition-colors ${rightPanelTab === 'ledger' ? 'bg-background text-accent-edge border-b-2 border-accent-edge' : 'text-text-muted hover:text-text-primary'}`}
            title={'模型这一局记下来的：好感内外两档、去过的地点、东西放在哪。\n记错了可以在这里删掉。'}
          >
            台账
          </button>
          {/*
            「笔」：局内切换叙事预设与文风（2026-11）。
            提示词是每轮现拼的（见 useGameEngine 里的 withNarrativePreset），
            所以这里改完**下一轮就生效**，不用重开一局。
          */}
          <button
            onClick={() => setRightPanelTab('style')}
            className={`flex-1 py-2 text-xs font-medium uppercase tracking-wider transition-colors ${rightPanelTab === 'style' ? 'bg-background text-accent-lantern border-b-2 border-accent-lantern' : 'text-text-muted hover:text-text-primary'}`}
            title={'换叙事预设与文风。\n改动下一轮生效 —— 不用重开一局。'}
          >
            笔
          </button>
        </div>
        <div className="flex-1 overflow-hidden">
          {rightPanelTab === 'inventory' && <InventoryPanel />}
          {rightPanelTab === 'relationships' && <RelationshipPanel />}
          {rightPanelTab === 'ledger' && <MemoryLedgerPanel />}
          {rightPanelTab === 'style' && (
            <div className="h-full overflow-y-auto p-3">
              <NarrativeControls />
            </div>
          )}
        </div>
        <DebugPanel
          dataInput={debugDataInput}
          dataOutput={debugDataOutput}
        />
      </aside>
    </div>
  )
}
