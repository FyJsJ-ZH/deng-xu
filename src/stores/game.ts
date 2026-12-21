import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import type { StoryState } from '@/types/story'
import type { AttributeDef, ResourceDef, SpriteLook, WorldCard } from '@/types/cards'
import { appendTimelineBeat, clipSummary, emptyMemory, ensurePlace, mergeMemory, normalizeMemory, renameInMemory, type MemoryPatch, type StoryMemory } from '@/utils/memory'
import { resolveStartTime } from '@/utils/gameTime'

/**
 * 运行时存档
 *
 * 原版的 aspects / resources 是写死的字段（8 种性相 + 资金/健康/理智）。
 * 现在改成由世界卡定义的动态字典，key 就是定义里的 id。
 */
export type AspectState = Record<string, number>
export type ResourceMap = Record<string, number>

export interface Item {
  id: string
  name: string
  description: string
  tags: string[]
}

export interface Lore {
  id: string
  name: string
  description: string
  principle: string
  level: number
}

export interface Rite {
  id: string
  name: string
  description: string
  requirements: string[]
}

export interface Language {
  id: string
  name: string
  description: string
  script: string
}

export interface Character {
  id: string
  name: string
  description: string
  relationship: string
  status: string
  location?: string
  stats?: Partial<AspectState>
  /** 角色卡的完整提示词资料，注入叙事 AI 用 */
  prompt?: string
  /** 头像（data URL 或 URL）：角色卡自带，优先级最高 */
  avatar?: string
  /**
   * 素材库头像 id。AI 在角色登场时从清单里挑一个，
   * 由 resolveAvatar() 解析成实际图片；avatar 存在时不使用。
   */
  avatarId?: string
  /**
   * 部件级显式外观（立绘用，来自世界卡或角色卡的 `look`）。
   *
   * ⚠️ 这个字段是**外观那边先写进 UI**、由本文件补上的类型定义：
   * `PortraitPanel` / `RelationshipPanel` 直接读 `char.look`，
   * 而运行时角色对象由本 store 定义 —— 少了它，`tsc` 会报
   * 「Property 'look' does not exist on type 'Character'」，
   * 整个项目的类型检查红着（与本源改动无关，但会被算成构建失败）。
   *
   * 它是**可选**的、纯数据字段：不填就由 resolveAvatar / recipeFor 按 id 兜底，
   * 不影响任何既有逻辑。改这个字段名之前请先搜一遍 components/**。
   */
  look?: SpriteLook
  /**
   * 这个人**以前被叫过的名字**（旧名）。
   *
   * ## 为什么需要记旧名（2026-11 第二十四轮）
   *
   * 玩家问了一句"你叫什么"，模型让这个孩子说"我叫小石头" ——
   * 于是卡片上的名字从「小满」变成「小石头」。
   *
   * 但线索是**按名字归属**的（`factOwner`）：「小满的住处」「小满没有别的家人」
   * 全部挂在旧名字下面。名字一改，那些线索就在抽屉里消失了 ——
   * 而它们明明还在线索页躺着。
   *
   * 同样地，模型下一轮如果把这个人写成「小满」，那又是另一个人了。
   * 记下旧名，等于给"同一个人"留一份别名表：
   *  - 面板用它把旧名字下的线索也收进来；
   *  - 提示词里可以说"他以前被叫过 X"，模型就不会把他当陌生人。
   *
   * 只增不减，按合并顺序去重。
   */
  aka?: string[]
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
  /**
   * 这条回复生成时模型的思维链（2026-11 补的类型）。
   *
   * ## 为什么它以前"长着但不存在"
   *
   * `useGameEngine` 早就往 history 里塞过这个字段（用条件展开绕过类型检查），
   * 但 `ChatMessage` 上**没有声明过它**，于是：
   *  - 渲染层从 history 取消息时只挑了 `role` / `content`，这个字段被丢掉；
   *  - 表现是流式时看得见思维链，**正文一写完就凭空消失**
   *    （流式的走 `streamingReasoning`，成品的走 history，后者没带上）。
   *
   * 声明在这里之后，类型系统才拦得住"顺手丢字段"这种改法。
   */
  reasoning?: string
  timestamp?: number
}

export interface GameTime {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  /**
   * **模糊时间**的显示文本（2026-12）。
   *
   * 有值时它优先于上面五个数字：界面显示它，交给模型时也只给这一句。
   * 见 `utils/gameTime.ts` 里 `WorldStartTime` 的说明 ——
   * 给模型一个"1950 年代的某个冬天"，比给它 `year: 1950` 安全得多，
   * 后者会让它煞有介事地算出"1953 年 1 月 7 日"。
   *
   * 一旦有人给了具体数字（AI 通过 `setTime` 推进时间），label 会被清掉。
   */
  label?: string
}

export interface Fact {
  id: string
  name: string
  description: string
}

export interface LocationInfo {
  id: string
  name: string
  description: string
  isUnlocked: boolean
}

/**
 * 一次叙事请求的**构成明细**（2026-11）。
 *
 * 网关面板上那一行 `输入 163.4 KB` 回答不了"为什么这么大"。
 * 这里按区块拆开，单位是**字符数**（中文按 1 个字符算，
 * 而网关多半按 UTF-8 字节显示 —— 所以还要给一个 `bytes`）。
 */
export interface PromptParts {
  /** 叙事 system prompt（世界书 + 骨架 + 角色卡 + 预设） */
  system: number
  /** 带进去的历史消息 */
  history: number
  /** 前情摘要 + 三层记忆 + 卷宗 + 已知信息这些附加块 */
  memory: number
  /** 最后那条 user 消息（玩家行动 + 本轮情境） */
  user: number
  /**
   * **贴尾段**（2026-11）：输出格式 + 预设贴尾 + 加固层 + 格式优先声明。
   *
   * 它单独有一条 system，位置在历史之后。单独计数是为了让玩家能自己核对
   * 「我预设里那段结尾格式，到底进没进去」——
   * 他原话：「开了防降级加固之后，预设的首尾格式不见了，只有正文」。
   * 那一轮他能看到的只有"输入 3.2 万字"，看不出任何一块是不是空了。
   */
  tail: number
  /** 全部消息的字符总数 */
  total: number
  /** 全部消息按 UTF-8 序列化后的字节数（与网关面板的口径接近） */
  bytes: number
  /**
   * 这一轮**有没有带预填**（2026-11）。
   *
   * 玩家问「这个预填真的起作用了吗」。代码层面它确实发得出去
   * （`buildBody` 在 messages 末尾追一条 assistant），但**端点认不认**
   * 看不出来 —— 有的中转会把它当历史忽略，有的直接当空回复。
   *
   * 有这个字段，至少能确认"我们这边发了没发"，把问题范围缩小一半。
   */
  prefill?: boolean
}

/**
 * 这一轮的时间花在哪（2026-11）。
 *
 * 玩家原话：「接中转站用本项目时慢得异常，酒馆最多十分钟出一轮，
 * 这里有时半小时都跑不出来」。
 *
 * 光看"半小时"判断不了该改什么。本项目的结构与酒馆**不一样**：它一轮发
 * 两次大请求 —— 正文一次、数据结算再一次，而酒馆只发一次。所以"慢一倍"
 * 是结构性的，问题只在于这两段各占多少：
 *
 * ```
 * 叙事 8:12 / 结算 11:30   → 换结算模型（别用会思考的那个）
 * 叙事 19:42 / 结算 0:08   → 正文那次本身在拖，查 max_tokens 与模型档位
 * 叙事 0:40 / 结算 0:50    → 都不慢，慢在别处（网络、排队）
 * ```
 */
export interface TurnTiming {
  /** 正文那一段总共花了多少毫秒（含流式失败降级、空包重试） */
  narrativeMs: number
  /** 数据结算总共花了多少毫秒（含放大额度重试） */
  analysisMs: number
  /** 正文实际发了几次请求 */
  narrativeCalls: number
  /** 结算实际发了几次请求 */
  analysisCalls: number
  /** 这一轮输入了多少字符（叙事那一次） */
  inputChars: number
  /**
   * 结算那一次请求送进去多少字符（2026-11）。
   *
   * 单独记它，是因为「结算慢」的原因常常**不在模型**：
   * 角色卡上的 `avatar`（base64 data URL）、`look`（立绘部件）、`prompt`
   * （整份人物资料）原来会原样跟着 JSON 进报文，几十万字符它一个字都用不上。
   * 有这个数，能一眼看出结算的输入是不是被撑爆了。
   */
  analysisChars?: number
}

/**
 * 一次 LLM 调用的用量（C9）
 *
 * `estimated` 是**必须**有的字段：很多 OpenAI 兼容端点（尤其是第三方中转与
 * 本地 ollama）在流式响应里根本不回 usage，而"看不到花了多少"正是这一项
 * 要解决的问题 —— 拿不到就按字符数估，但必须**诚实标出来是估算**，
 * 不能让玩家把估算值当成账单。
 */
export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  /** true = 接口没回 usage，数字是按字符数估的 */
  estimated: boolean
  /**
   * 输入里**命中缓存**的那部分 token（DeepSeek 等会回 `prompt_cache_hit_tokens`）。
   *
   * 为什么值得单独存：命中价与未命中价能差 **50 倍**（0.02 对 1 元/百万）。
   * 不记它就只能把全部输入按未命中算，玩家看到的金额会被明显高估 ——
   * 而这个项目的提示词**每轮开头几乎完全一样**（世界书、规则、主角卡都在前面），
   * 服务商的自动前缀缓存命中率其实很高。
   *
   * 拿不到就是 `undefined`（按全部未命中算，偏保守）。
   */
  cacheHitTokens?: number

  /**
   * 这笔用量**发生在什么时候**（毫秒时间戳，2026-11）。
   *
   * ## 为什么必须有它
   *
   * 玩家对过一次账：这一轮后台花了七分钱，游戏里只显示四分。
   *
   * 光看单价和 token 都对得上，问题在**峰谷**。DeepSeek 的高峰时段是
   * 北京时间工作日 9:00–12:00、14:00–18:00，那一档单价翻倍。
   * 而金额是**看工具条那一刻**才折算的 —— 中午 12 点打的那一轮，
   * 晚上七点再看，就被按"空闲"算了，直接少一半。
   *
   * 所以记录用量时把时刻一起存下来，折算时用**那一刻**的峰谷，
   * 而不是"你现在看表的时间"。
   *
   * 累加（`addUsage`）时保留**最近一次**的时间 —— 一局里的多轮没法
   * 精确分摊，但"最近那次"比"现在"准得多。
   */
  at?: number
}

/**
 * 一轮结束时玩家能感知到的状态快照（B8 回溯用）
 *
 * ## 取舍一：为什么**只**存这几项，而不是整份 store
 *
 * 回滚需要历史快照，最直白的做法是每轮存一份 "整个 store 的深拷贝"。
 * 那不可行：`history` 每轮都在增长，第 N 轮存一次就等于把前面所有叙事
 * 再复制一份 —— 总占用是 O(轮数²)，几十轮就能把 localStorage 的 5MB 撑爆，
 * 而**写爆配额是静默的**（persist 中间件吞掉 QuotaExceededError），
 * 表现为"存档突然不再保存"。用存档损坏去换一个方便功能，代价太大。
 *
 * 所以这里只存**玩家能感知、且会被 AI 改写的那几项**：
 * 摘要、三层记忆、数值（属性/资源/物品/关系/时间/地点/剧情）。
 * 不存的：世界卡定义（`attributeDefs`/`resourceDefs`，只由世界卡决定，
 * 回滚时不需要动）、角色卡的完整提示词资料 `character.prompt`
 * （属于配置不属于进度，带上只会让每份快照白白变大一截）。
 *
 * ## 取舍二：历史存**增量**，不存副本
 *
 * 就算排除掉上面那些，`history` 本身仍然是最大的一块，而它每轮只**追加**几条。
 * 于是这里不再每轮深拷贝整个 history，只存这一轮新增的那几条
 * （`historyDelta`）与当时的**绝对长度**（`historyLength`）：
 *
 *  - 占用从 O(轮数²) 降到 O(总消息数) —— 与"只存一份当前历史"同量级；
 *  - 回滚时**无损重放**：从最早的那份增量开始依次拼接，
 *    得到的就是那一轮的完整历史（历史只追加、从不插改，这是本项目的不变量）。
 *
 * 代价是回滚要做一次 O(N) 的拼接，并且**依赖"历史只追加"这个前提**。
 * 所以 `rewindTo` 会在重放后校验长度，对不上就如实返回 false ——
 * 宁可告诉玩家"这一轮回不去"，也不要拿一段错位的历史去冒充那个时刻。
 *
 * ## 取舍三：回溯不清归档
 *
 * 超出热数据的历史已经被归档进 IndexedDB（见 utils/historyArchive.ts）。
 * 回滚到第 N 轮时，快照里的历史是那一轮的热数据；归档里可能既有**更早的、
 * 仍然有效**的叙事，也可能有**被回滚掉的那几轮**（归档是定时发生的，
 * 无法精确定位切割点）。这里选择：回溯后**清空归档**
 * （见 useGameEngine.rewindToTurn）。代价是更早的旧叙事正文会丢
 * （要点仍在 summary 与 memory 里），换来的是不把"玩家已经取消的未来"
 * 重新读回上下文 —— 后者会直接写坏故事。
 */
export interface TurnSnapshot {
  /** 这一轮结束时是第几轮（正整数；0 = 开局前） */
  turn: number
  /**
   * 这一轮**玩家输入的行动原文**（2026-10 新增）。
   *
   * ## 为什么必须单独存它
   *
   * `history` 里其实**只有两种**消息：assistant（叙事）与 system（状态变更）——
   * 玩家的输入从来没有落进历史，它只出现在**发给模型的 messages** 里。
   * 于是玩家打开回溯下拉时看到的只有「第 3 轮」「第 7 轮」这种编号，
   * 完全想不起来那一轮自己干了什么，也就无从判断该退回哪一轮。
   *
   * 存进快照而不是补进 history，是刻意的：history 每轮都要整段发给模型，
   * 往里加消息等于每轮多花 token；而这个字段只服务于**回溯界面**。
   */
  playerAction?: string
  /** 这一轮**新增**的消息（不包含之前的轮次） */
  historyDelta: ChatMessage[]
  /** 拍快照时 history 的绝对长度，回放时用它核对是否错位 */
  historyLength: number
  summary: string
  memory: StoryMemory
  resources: ResourceMap
  aspects: AspectState
  inventory: Item[]
  characters: Character[]
  lores: Lore[]
  rites: Rite[]
  languages: Language[]
  locations: LocationInfo[]
  unlockedDoors: string[]
  knownFacts: string[]
  facts: Fact[]
  readBooks: string[]
  masteredLores: string[]
  tags: string[]
  story: StoryState
  time: GameTime
  identity: string
  location: string
  sceneId?: string
  stage: string
  currentOptions: any[]
  turnsSinceLastMajorEvent: number
}

/**
 * 回溯快照最多保留多少轮。
 *
 * 超过就丢最旧的：这个功能是"退几步重来"（玩家实测通常退 1~5 轮），
 * 而不是"整局任意时间旅行"。保住最近 60 轮，既覆盖真实用法，
 * 又给 localStorage 配额留足余量（增量存法下 60 轮 ≈ 一段热历史的体积）。
 */
export const MAX_TURN_SNAPSHOTS = 60

/**
 * 判断一份快照是不是**真正可用的开局锚点**。
 *
 * ## 为什么需要这个判据
 *
 * turn 0 的语义是"第一幕生成之前"，那一刻 `history` 必须是空的。
 * 一个 `historyLength > 0` 的 turn 0 不是锚点，它是**用中局状态冒充开局**：
 * `replayHistory` 的"截断当前历史"那条路径会照单全收，
 * 于是「回到开局」还原出一段几十条的历史，接着那段历史重新生成"第一幕" ——
 * 玩家看到的是第 9 轮接着往下写，而不是重开（2026-11 实测的第二个坑）。
 *
 * 这种假锚点只有一个来源：把「继续」当成了「开局」（见 `startGame` 与
 * `resumeGame` 的区分的说明）。旧的存档里可能就躺着这么一份，
 * 所以读档时（`reconcileGameState`）与渲染下拉时（`canRestartOpening`）
 * 都要过一遍这道校验，而不是只看 `turn === 0`。
 */
export function isOpeningSnapshot(snapshot: TurnSnapshot): boolean {
  if (!snapshot || snapshot.turn !== 0) return false
  if (snapshot.historyLength !== 0) return false
  return Array.isArray(snapshot.historyDelta) && snapshot.historyDelta.length === 0
}

/**
 * 从轮次升序的快照链里重放出第 `turnIndex` 轮的历史。
 *
 * @param currentHistory 当前的热历史 —— 重放**最新那一轮**时直接取它的前缀，
 *                       这是唯一不会受"最旧快照被裁掉"影响的一条路径
 *                       （见下面"两条路径"的说明）。
 *
 * ## 为什么会有两条路径
 *
 * 快照只保留最近 MAX_TURN_SNAPSHOTS 轮，而历史是**绝对**累积的：
 * 一旦最旧的快照被裁掉，链的起点就落在历史中间，前半段无从复原。
 * 于是：
 *
 *  - **回到最新一轮**（最常见的一种："刚刚那轮我不满意"）→ 直接截断当前历史。
 *    它一定是正确的：当前历史 = 那一轮的历史 + 之后追加的东西。
 *  - **回到更早的轮次** → 从链的起点把增量拼起来（基线校验保证不错位）。
 *    受保留窗口限制，能回多久就是多久，回不去的如实返回 null。
 *
 * 返回 null 一律意味着"这一轮回不去"，调用方必须原样告诉玩家，
 * 绝不能拿一段错位的历史去冒充那个时刻。
 */
export function replayHistory(
  snapshots: TurnSnapshot[],
  turnIndex: number,
  currentHistory: ChatMessage[] = [],
): ChatMessage[] | null {
  const chain = snapshots
    .filter(s => s.turn <= turnIndex)
    .sort((a, b) => a.turn - b.turn)
  const target = chain.find(s => s.turn === turnIndex)
  if (!target) return null

  // —— 路径一：目标就是最新一轮 → 直接截断当前历史 ——
  /*
    这一条**故意不走校验**：当前历史是活的真相，"截断到某一轮的长度"
    在语义上永远成立，不需要快照元数据佐证。这也让"刚刚那轮不算，重来"
    这个最常用的回溯不会因为更早的快照被弄脏而失效。
  */
  const newest = snapshots.length ? snapshots[snapshots.length - 1] : null
  if (newest && newest.turn === turnIndex) {
    return currentHistory.slice(0, Math.min(newest.historyLength, currentHistory.length))
  }

  // —— 路径二：从链的起点重放增量 ——
  const start = chain[0]
  /*
    起点那份快照之前可能还有没被记录的消息（最旧的快照被裁掉之后就会这样）。
    用它的 `historyLength - delta.length` 当基线是**刻意**的：

     - 正常情况下基线为 0，等于"这份快照就是从历史开头开始的"；
     - 被裁过时基线为正，说明前面还有内容 —— 我们不假装那部分不存在，
       而是把它算进长度校验，重放结果照样对齐（窗口内的轮次依然可回滚）。
       少了这一步，一旦开始裁剪快照，**所有**回溯都会失败。

    ⚠️ **基线那段必须真的拼回去**（2026-11 修）。

    原先这里只用 baseline 做长度校验，却**没有把前面那几条放进返回值** ——
    于是重放出来的 `history` 只有窗口内的部分，长度校验反而"因为算上了 baseline
    的缺口"而通过。玩家看到的后果是：回退之后**翻到最上面少了一截对话**
    （「最开始的对话消失了，翻到上面只有第二轮」）。

    那一段在 `currentHistory` 的前缀里还在（任何一次回退都不会改到它们），
    直接取过来接上就行。取不够就说明这段历史真的没了 —— 宁可回不去。
  */
  const baseline = Math.max(0, start.historyLength - (start.historyDelta?.length ?? 0))

  const history: ChatMessage[] = []
  if (baseline > 0) {
    if (currentHistory.length >= baseline) history.push(...currentHistory.slice(0, baseline))
    // 取不够 prefix 也**不要在这里放弃** —— 掉到下面的内容定位再试一次
  }
  if (history.length === baseline || baseline === 0) {
    for (const s of chain) {
      const delta = s.historyDelta ?? []
      /*
        链必须首尾相接：拼到这里应该正好是 `historyLength` 条。
        对不上说明快照链中间缺了一环（失败的一轮没拍快照、手动清过历史、归档裁过等）——
        长度对不上就**别硬拼**，交回给上面的调用方走内容定位。
      */
      if (history.length !== s.historyLength - delta.length) break
      history.push(...delta)
      if (s.turn === turnIndex) break
    }
    if (history.length === target.historyLength) return history
  }

  // —— 路径三：长度对不上 ——
  /*
    ── 顺序是关键：能按长度切就按长度切（2026-12 修）──

    一开始反过来（先内容定位、失败再按长度），结果出了两个问题：

      1. `delta` 残缺时（同一轮被拍过两次快照），内容匹配会命中靠后的位置，
         `slice(0, i + delta.length)` 切出一段**比目标轮更长**的历史 ——
         数值回滚了、界面还停在后面，就是玩家报的"结算消失"。
      2. 就算命中的位置靠前，`i + delta.length` 也会**少切**一条 ——
         典型是被切掉的是那一轮的「状态变更」系统消息，
         玩家回头一看：数值对了，但那轮发生过什么没有任何记录。

    `historyLength` 虽然被叫"脏元数据"，但它绝大多数时候是准的；
    真正会失真的场景只有一个 —— 历史被归档/导入换掉了，条数**比它短**。
    那时按长度切根本不成立（会切到当前历史的末尾，内容全错），
    才轮到内容定位上场。
  */
  if (target.historyLength > 0 && target.historyLength <= currentHistory.length) {
    /*
      ⚠️ 这条只是**先试一下**，结果仍要过内容校验（见下面 locateByContent 的说明）。

      为什么不能直接返回：`historyLength` 脏的时候（第 2 轮被记成 5 条而不是 4 条），
      按它切会多切一条，玩家"回到第 2 轮"却看见第 3 轮的第一句。
      已有的测试专门钉这个场景。
    */
  }
  return locateByContent(target, currentHistory, baseline)
}

/**
 * 按**正文内容**在活历史里找回"这一轮结束时"的位置。
 *
 * ## 为什么必须有这么一条
 *
 * 前两条路径全都依赖 `historyLength` 这个**绝对条数**。而历史会被
 * 归档（`historyArchive`）裁短、会被导入的存档换成另一份、
 * 会在「重新生成」里被退回 —— 任何一次长度变化都会让所有快照的
 * `historyLength` 集体错位，于是**每一轮回溯都失败**：
 * 玩家看到的是「第 N 轮的快照已经不在」，而那一轮的正文明明还在屏幕上。
 *
 * 长度是不可靠的元数据，**内容才是**。这里拿这一轮的 `historyDelta`
 * 去活历史里做一次连续的整段匹配：
 *
 *  - 命中 → 截到匹配段的末尾，就是那一轮结束时的历史；
 *  - 没命中（正文真的被归档走了 / 被覆盖了）→ 返回 null，如实回不去。
 *
 * 用**整段**而不是只看第一条：叙事里有大量重复句（「他点了点头」），
 * 单条匹配会撞到别的轮次上；整段连续命中几乎不可能误配。
 *
 * ## ⚠️ 命中之后还要过一道自洽校验（2026-12）
 *
 * 玩家报「返回前面几轮时已有的结算消失」，查下来的形状是：
 * **数值回滚了，历史没回滚** —— 界面还显示着后面几轮的正文，
 * 而状态是第 N 轮的。这种撕裂比"回不去"糟得多。
 *
 * 来源就在这里：`delta` 不完整时（同一轮被拍过两次快照、只留下了一部分；
 * 或者历史被外部截短过），拿一条短 delta 去匹配，会命中靠后的位置，
 * `slice(0, i + delta.length)` 于是返回一段**比目标轮更长**的历史。
 *
 * 所以现在要求匹配结果与快照自己声称的 `historyLength` 对得上：
 * 对不上说明这份 delta 不足以定位，宁可返回 null 让上层如实报错 ——
 * "回不去"是一次明确的失败，"回去一半"是一个会一直留着的不一致。
 */
function locateByContent(
  target: TurnSnapshot,
  currentHistory: ChatMessage[],
  baseline: number,
): ChatMessage[] | null {
  /*
    ⚠️ `baseline > 0` 说明这份 delta **不是从历史开头算起的**（它前面还有内容
    没被这个快照记下来）。那种情况下"匹配到 delta 的末尾"并不等于
    "到了这一轮结束" —— delta 只覆盖了后半段，切出来会少一截。

    玩家报的「返回前面几轮时已有的结算消失」，最直接的一条就是这个：
    重放少了那几条消息，其中往往正好是那一轮的「状态变更」系统消息。

    所以只信"delta 从 0 开始"的那种快照。其余的如实回不去。
  */
  if (baseline > 0) return null

  const delta = target.historyDelta ?? []
  if (!delta.length) return null
  const key = delta[0]?.content
  if (!key) return null

  for (let i = currentHistory.length - delta.length; i >= 0; i--) {
    if (currentHistory[i]?.content !== key) continue
    let matched = true
    for (let j = 1; j < delta.length; j++) {
      if (currentHistory[i + j]?.content !== delta[j].content) { matched = false; break }
    }
    if (!matched) continue
    const end = i + delta.length
    /*
      ⚠️ 只拒绝"切过头"（2026-12 修，比"必须等于 historyLength"更准）。

      `end > target.historyLength` 说明这份 delta 落到了目标轮**之后**的位置 ——
      典型的成因是 delta 残缺（同一轮被拍过两次快照，只剩下尾巴），
      拿一条短 delta 去匹配会命中靠后的正文。
      切出来的历史比目标轮更长，而数值却是目标轮的 —— 那就是玩家报的
      "返回前面几轮时已有的结算消失"：界面上的正文还停在后面，状态已经退回去了。

      `end < target.historyLength` 反而是可以接受的：那是 `historyLength`
      这个元数据脏了（历史被归档裁短过），而正文明确在那里 ——
      按内容定位本来就是为了救这种情况。
    */
    if (end > target.historyLength) continue
    return currentHistory.slice(0, end)
  }
  return null
}

/**
 * 把当前状态拍成一份快照。
 *
 * `historyDelta` 由调用方给（每轮只存增量；开局那份是空数组）。
 * 深拷贝是必须的：`characters` 里的元素、`story.flags` 这类嵌套对象会被
 * AI 就地合并（UPDATE_CHARACTER），只存引用的话快照会**跟着未来一起变**，
 * 回溯就成了"回到现在"。JSON 往返是最省事且够用的深拷贝（全是纯 JSON 值）。
 */
function snapshotOf(
  state: GameState,
  turn: number,
  historyDelta: ChatMessage[],
  historyLength: number,
  playerAction?: string,
): TurnSnapshot {
  return JSON.parse(JSON.stringify({
    turn,
    playerAction: typeof playerAction === 'string' && playerAction.trim() ? playerAction.trim() : undefined,
    historyDelta,
    historyLength,
    summary: state.summary,
    memory: state.memory,
    resources: state.resources,
    aspects: state.aspects,
    inventory: state.inventory,
    characters: state.characters,
    lores: state.lores,
    rites: state.rites,
    languages: state.languages,
    locations: state.locations,
    unlockedDoors: state.unlockedDoors,
    knownFacts: state.knownFacts,
    facts: state.facts,
    readBooks: state.readBooks,
    masteredLores: state.masteredLores,
    tags: state.tags,
    story: state.story,
    time: state.time,
    identity: state.identity,
    location: state.location,
    sceneId: state.sceneId,
    stage: state.stage,
    currentOptions: state.currentOptions,
    turnsSinceLastMajorEvent: state.turnsSinceLastMajorEvent,
  })) as TurnSnapshot
}

/** 从快照里重建一份完整的运行时状态（缺失字段用当前值兜底） */
function snapshotToState(snapshot: TurnSnapshot, history: ChatMessage[]) {
  return {
    history,
    summary: snapshot.summary,
    memory: snapshot.memory,
    resources: snapshot.resources,
    aspects: snapshot.aspects,
    inventory: snapshot.inventory,
    characters: snapshot.characters,
    lores: snapshot.lores,
    rites: snapshot.rites,
    languages: snapshot.languages,
    locations: snapshot.locations,
    unlockedDoors: snapshot.unlockedDoors,
    knownFacts: snapshot.knownFacts,
    facts: snapshot.facts,
    readBooks: snapshot.readBooks,
    masteredLores: snapshot.masteredLores,
    tags: snapshot.tags,
    story: snapshot.story,
    time: snapshot.time,
    identity: snapshot.identity,
    location: snapshot.location,
    sceneId: snapshot.sceneId,
    stage: snapshot.stage,
    currentOptions: snapshot.currentOptions,
    turnsSinceLastMajorEvent: snapshot.turnsSinceLastMajorEvent,
  }
}

/** 历史里有几轮叙事（= 有几条 assistant 消息）。回溯的轮次编号就以此为基准 */
export function countTurns(history: ChatMessage[]): number {
  return (history || []).filter(m => m?.role === 'assistant').length
}

/** 累计用量的起点。注意它**不是** null，而是零值 —— 界面不必处处判空 */
export const EMPTY_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  estimated: false,
}

/** 两次用量相加（累加时只要有一次是估算，整体就标成估算） */
export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const hit = (a.cacheHitTokens ?? 0) + (b.cacheHitTokens ?? 0)
  const out: TokenUsage = {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    estimated: a.estimated || b.estimated,
  }
  // 两边都没报缓存命中就保持 undefined —— 0 会让"未知"看起来像"确实没命中"
  if (hit > 0) out.cacheHitTokens = hit
  // 保留"最近一次"的时刻：峰谷折算要用它，见 TokenUsage.at 的说明
  const at = b.at ?? a.at
  if (typeof at === 'number') out.at = at
  return out
}

export interface GameState {
  // —— 世界卡定义的快照（用于渲染与结算）——
  /** 属性定义，含显示名与颜色 */
  attributeDefs: AttributeDef[]
  /** 资源定义，含显示名与上限 */
  resourceDefs: ResourceDef[]

  resources: ResourceMap
  aspects: AspectState
  inventory: Item[]
  lores: Lore[]
  rites: Rite[]
  languages: Language[]
  characters: Character[]
  locations: LocationInfo[]
  unlockedDoors: string[]
  stage: string
  location: string
  /**
   * 当前场景背景 id（来自 SCENE_CATALOG）。
   * AI 在场景明显切换时通过 SET_SCENE 更新它，叙事区据此换背景图。
   */
  sceneId?: string
  time: GameTime
  identity: string
  history: ChatMessage[]
  summary: string
  /**
   * 长期记忆的三层结构（A1）。
   *
   * 与 `summary` 并列而不是取代它：`summary` 是"这一路的经过"的连贯散文，
   * 三层是**要点**（关系现状 / 未结线索 / 按轮次的时间线）。
   * 两者解决的是不同的丢失 —— 前者丢的是语气与来龙去脉，
   * 后者丢的是"谁欠谁"这种一句话的事实。
   */
  memory: StoryMemory
  tags: string[]
  story: StoryState
  currentOptions: any[]
  isGameStarted: boolean
  knownFacts: string[]
  facts: Fact[]
  readBooks: string[]
  masteredLores: string[]

  // —— C9：成本可见 ——
  /** 最近一轮的两次调用累计用量（叙事 + 数据） */
  lastUsage: TokenUsage | null
  /**
   * 本次会话（从开局算起）的累计用量。
   *
   * 存 token 数而不是钱：单价会变（服务商调价、用户换模型），
   * 存钱就等于把过时的汇率钉进存档；存 token 则任何时候都能重算，
   * 界面上的金额只是当下的**换算显示**。
   */
  sessionUsage: TokenUsage
  /** 累加一次调用的用量，并把结果同步到 lastUsage */
  recordUsage: (usage: TokenUsage) => void
  /** 一轮开始时清零 lastUsage（避免把上一轮的数字当成本轮） */
  clearLastUsage: () => void
  /** 清零累计（玩家开始新一局或想重新观察时用） */
  resetSessionUsage: () => void
  /**
   * 上一轮叙事请求的**构成**（字数 / 字节）。
   *
   * ## 为什么单独记（2026-11，玩家问「怎么会有十万输入」）
   *
   * 他看到网关面板上 `输入 163.4 KB`，而自己的世界书、卡、预设加起来远没这么多。
   * 光看总数回答不了这个问题 —— 得能拆开：**世界书占多少、历史占多少、记忆占多少**。
   * 这三个数是查"摘要器是不是漏了""历史是不是没裁"的唯一入口，
   * 而它们只有构建 messages 的那一刻才知道。
   */
  lastPromptParts: PromptParts | null
  setPromptParts: (parts: PromptParts | null) => void
  /**
   * 服务端回包里那个 `model` 字段（**实际**提供服务的模型名）。
   *
   * 为什么要单独存它：我们在配置里写的是别名 —— `deepseek-flash` 背后是
   * V4.1-Flash-1017，明天可能是另一个版本；中转站还可能悄悄换路由。
   * 玩家问「到底在调什么模型」时，配置里那个字符串回答不了，
   * 只有回包里的这个字段能。界面上把它摆在模型设置里。
   */
  lastResponseModel: string
  recordResponseModel: (model: string) => void

  /**
   * 这一轮的时间花在哪（2026-11）。
   *
   * 玩家原话：「接中转站用本项目时慢得异常，酒馆最多十分钟出一轮，
   * 这里有时半小时都跑不出来」。
   *
   * 光看"半小时"判断不了该改什么。本项目的结构与酒馆**不一样**：
   * 它一轮发两次大请求 —— 正文一次、数据结算再一次，
   * 而酒馆只发一次。所以"慢一倍"是结构性的，问题只在于这两段各占多少。
   *
   * 把这四个数摆出来，"叙事 8:12 / 结算 11:30"和"叙事 19:42 / 结算 0:08"
   * 指向完全不同的两处改动。
   */
  lastTurnTiming: TurnTiming | null
  recordTurnTiming: (timing: TurnTiming) => void

  // Player Profile
  playerName: string
  playerGender: string
  playerAppearance: string
  /**
   * 玩家头像（data URL）。
   * 之前它只存在于 session store 里，游戏界面从来没读过 ——
   * 于是「上传了头像但游戏里看不到」。这里存一份供状态栏渲染。
   */
  playerAvatar?: string

  // Anti-Railroading
  turnsSinceLastMajorEvent: number

  // Actions
  /** 用世界卡初始化数值体系；开局前调用（会**重置**数值） */
  initFromWorld: (world: WorldCard) => void
  /**
   * 把世界卡的**定义**同步进来（属性 / 资源），**只补不改**。
   *
   * ## 为什么需要它（B5：世界状态与世界卡分离）
   *
   * `attributeDefs` / `resourceDefs` 原先只在**开局那一刻**由 `initFromWorld()`
   * 拷进来一份，之后就是一份**冻结的快照** —— 玩家在卡片编辑器里给世界加了一个属性，
   * 正在进行的这一局**看不到它**，必须重开一局才生效。
   *
   * 根子上是"世界定义"与"这一局的进度"混在了一个 store 里。现在明确：
   * **真源是世界卡**（`session.world`），下面这两个字段只是为了让渲染与结算
   * 少绕一层而留的**缓存**，世界卡一变就刷新它。
   *
   * ⚠️ 与 `initFromWorld` 的语义差别：那个是"开档，一切从头"，
   * 这个是"卡改了，把定义追上来"—— **绝不重置已有的数值**。
   */
  syncWorldDefs: (world: WorldCard) => void
  setPlayerProfile: (name: string, gender: string, appearance: string, avatar?: string) => void
  incrementTurnCounter: () => void
  resetTurnCounter: () => void

  setResources: (resources: ResourceMap) => void
  modifyResource: (key: string, amount: number) => void
  setAspects: (aspects: AspectState) => void
  addItem: (item: Item) => void
  removeItem: (itemId: string) => void
  addCharacter: (character: Character) => void
  updateCharacter: (id: string, updates: Partial<Character>) => void
  addLocationInfo: (location: LocationInfo) => void
  addRite: (rite: Rite) => void
  addLanguage: (language: Language) => void
  unlockDoor: (door: string) => void
  addTag: (tag: string) => void
  setLocation: (location: string) => void
  /** 切换场景背景；传 undefined 表示回到默认（无背景） */
  setScene: (sceneId?: string) => void
  setTime: (time: Partial<GameTime>) => void
  advanceTime: (minutes: number) => void
  setIdentity: (identity: string) => void
  addHistory: (message: ChatMessage) => void
  /** 清空对话历史（换卡重开用） */
  clearHistory: () => void
  updateSummary: (summary: string) => void
  /**
   * 用增量补丁更新三层记忆。
   *
   * 走 `mergeMemory`（并集 + 同人覆盖）而不是整体替换，理由见 utils/memory.ts ——
   * 模型漏写一层不能让那一层永久消失。
   */
  patchMemory: (patch: MemoryPatch) => void
  /**
   * **整体替换**记忆（不走合并）。
   *
   * 只有一个用途：「记忆台账」面板里的人工编辑（删掉记错的一条、改错的名字）。
   * 那是**人**在做决定，而 `mergeMemory` 的并集/覆盖规则是为**模型漏写**设计的 ——
   * 用合并规则去执行删除，永远删不掉。
   * 复制一份改完塞回来，比给每种台账各写一个 remove 简单得多。
   */
  setMemory: (memory: StoryMemory) => void
  /** 每轮结束时机械记账：往时间线追加一条"这一轮发生了什么" */
  appendTimeline: (turn: number, text: string) => void

  // —— B8：回溯 ——
  /**
   * 每轮结束时拍一张快照。占用与取舍见 `TurnSnapshot` 的注释。
   *
   * 只在**一轮真正结束**时调用（叙事 + 结算都完成），
   * 半途失败的一轮不留快照 —— 否则回溯会退回到一个"数据结算没跑"的残缺状态。
   *
   * @param playerAction 这一轮玩家输入的行动原文（存进快照，供回溯界面显示）。
   *                     可以不传（开局那一轮就没有玩家输入）。
   */
  pushTurnSnapshot: (turn: number, playerAction?: string) => void
  /**
   * 把某一轮快照里的**状态字段**刷成当前值（2026-12）。
   *
   * ## 为什么需要它
   *
   * 玩家原话：「结算失败后重新结算，就算成功了，回到前几轮功能里也没有那一轮」。
   *
   * 流程是这样的：叙事成功 → 结算失败（内层 catch 吃掉，不抛出）→
   * `pushTurnSnapshot` 照常执行 —— 它拍下的是**结算失败那一刻**的状态
   * （数值没变）。之后玩家点「只重试结算」成功，数值变了，
   * 但快照还是那份旧的。回溯到这一轮，得到的是"没结算"的数值。
   *
   * 这里只更新状态字段：`historyDelta` / `historyLength` / `playerAction`
   * **原样保留** —— 它们是重放历史用的，重算会把 delta 洗成空数组
   * （`pushTurnSnapshot` 对已存在的那一轮做 slice(len) 就是空），
   * 那样回溯反而坏了。
   */
  refreshTurnSnapshot: (turn: number) => void
  /**
   * 回滚到第 `turnIndex` 轮**结束时**的状态。
   *
   * 轮次编号以"第几条 assistant 消息"为准（见 `countTurns`），
   * 因为那是玩家心里的"第几轮"：他看见的每一段叙事算一轮。
   *
   * 回滚范围 = `TurnSnapshot` 里那几项；世界卡定义（属性/资源体系）不动。
   * 找不到该轮的快照时**什么都不做**并返回 false，绝不猜一个近似状态 ——
   * 半对的回滚比不回滚更伤（玩家会以为回滚成功了）。
   */
  rewindTo: (turnIndex: number) => boolean
  /**
   * 开局：切进游戏界面，并拍一份 **turn 0** 快照（第一幕生成之前的锚点）。
   *
   * ⚠️ 只给"真正新开一局"用。**续玩已有存档必须用 `resumeGame`** ——
   * 这两个动作原先是一回事，而 `startGame` 会把 `turnSnapshots` 整个换掉，
   * 于是从标题页点「继续」进游戏，这一局的轮次快照就被抹成了孤零零的 turn 0
   * （2026-11 玩家实测：载入存档后回退栏里只剩「回到开局」）。
   */
  startGame: () => void
  /**
   * 续玩：只把界面切回游戏，一个字节的数据都不动。
   *
   * 存档本来就一直在 localStorage 里（history / 数值 / 快照 / 摘要全在），
   * 「继续」要做的事只有把 `isGameStarted` 置真 —— 重新初始化任何东西，
   * 都是在拿玩家的存档冒险。
   */
  resumeGame: () => void
  /**
   * 清空一局（数值、历史、记忆、快照全归零）。
   *
   * @param opts.keepStarted 保持 `isGameStarted` 为 true。
   *
   *   ⚠️ 这个选项是为「重开本局」加的（2026-11）。`resetGame()` 默认会把它设成
   *   false，而 `App` 是按这个字段决定渲染 `GameShell` 还是 `StartScreen` ——
   *   于是重开的那一瞬间游戏界面被卸载又挂载，`GameShell` 里那个
   *   「history 为空就自动开演」的 effect 拿到新的 ref，**立刻自动生成第一幕**。
   *   玩家还没来得及按设计去调文风与预设，钱已经花了。
   *
   *   一次 set 就把状态落到最终值，中间没有 false，界面就不会抖。
   */
  resetGame: (opts?: { keepStarted?: boolean }) => void
  returnToTitle: () => void

  // Story Actions
  setStoryState: (state: Partial<StoryState>) => void
  completeEvent: (eventId: string) => void
  setOrigin: (origin: string | null) => void
  addFact: (fact: string | Fact) => void
  markBookAsRead: (bookId: string) => void
  markLoreAsMastered: (lore: string | Lore) => void
  setCurrentOptions: (options: any[]) => void

  // Snapshot Actions
  lastStateSnapshot: any | null
  saveSnapshot: () => void
  restoreSnapshot: () => void

  /** 按轮次索引的回溯快照（B8），升序 */
  turnSnapshots: TurnSnapshot[]
}

/** 没有任何世界卡时的兜底数值体系（保证 UI 不会空掉） */
export const FALLBACK_ATTRIBUTES: AttributeDef[] = [
  { id: 'might', name: '武力', description: '体魄、搏斗与威慑', color: '#ef4444' },
  { id: 'wits', name: '智识', description: '推理、学识与观察', color: '#3b82f6' },
  { id: 'charm', name: '魅力', description: '言辞、共情与影响力', color: '#a855f7' },
]

export const FALLBACK_RESOURCES: ResourceDef[] = [
  { id: 'health', name: '生命', initial: 5, max: 5, color: '#ef4444', critical: true },
  { id: 'energy', name: '精力', initial: 5, max: 5, color: '#eab308' },
]

function emptyMap(defs: { id: string }[]): Record<string, number> {
  return defs.reduce<Record<string, number>>((acc, d) => {
    acc[d.id] = 0
    return acc
  }, {})
}

function resourceMap(defs: ResourceDef[]): ResourceMap {
  return defs.reduce<ResourceMap>((acc, d) => {
    acc[d.id] = d.initial
    return acc
  }, {})
}

/**
 * 判两个角色名是不是同一个人。
 *
 * ## 为什么不用 id
 *
 * `Character.id` 是**模型自己编的**（见 `addCharacter` 里那段注释）：
 * 同一轮叫 `xiao_man`、下一轮叫 `xiaoman_pcj`，都是它的自由发挥。
 * 而名字是它在正文里**必须**写对的东西 —— 玩家看到的也是名字。
 * 所以"是不是同一个人"这件事，名字比 id 可靠。
 *
 * ## 归一化的尺度：保守
 *
 * 只抹掉三样东西：括号里的注解（「小满（男孩）」）、空白、大小写。
 * **不做**包含判断（"小满" ⊂ "小满的爷爷"）—— 那会把两个不同的人并成一个，
 * 而并错比分开更坏：模型会把甲的来历安到乙头上，玩家一眼就能看出不对。
 */
export function sameCharacterName(a: string, b: string): boolean {
  const norm = (s: string) => String(s || '')
    .replace(/[（(][^)）]*[)）]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase()
  const x = norm(a)
  const y = norm(b)
  return x.length > 0 && x === y
}

/**
 * 最长公共**连续**片段的长度（只数汉字/字母/数字，忽略标点空白）。
 *
 * 为什么不用"字符集合重合率"：中文里"的、了、在、他"每个字都在重合，
 * 任何两段中文的集合重合率都不低，阈值根本拉不开。
 * 而**连续**片段是特征：「穿一件大了两号的旧罩衫」这种句子不会碰巧重复。
 */
export function longestCommonRun(a: string, b: string): number {
  const norm = (s: string) => String(s || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '')
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return 0
  let prev = new Array<number>(y.length + 1).fill(0)
  let best = 0
  for (let i = 1; i <= x.length; i++) {
    const cur = new Array<number>(y.length + 1).fill(0)
    for (let j = 1; j <= y.length; j++) {
      if (x[i - 1] === y[j - 1]) {
        cur[j] = prev[j - 1] + 1
        if (cur[j] > best) best = cur[j]
      }
    }
    prev = cur
  }
  return best
}

/** 两段描述出现这么长的相同片段，就基本是同一段话 */
const SAME_PERSON_LCS = 10
/** 关系文本互相包含、且双方都够长时，也算同一人 */
const SAME_PERSON_NOTE = 8

/**
 * 归一化后的字数（只数汉字/字母/数字，与 `longestCommonRun` 同一口径）。
 *
 * 算占比必须用它：`longestCommonRun` 把标点空白都剔掉了，
 * 拿原串的 `.length` 当分母会让比例系统性偏小。
 */
function runLength(s: string): number {
  return String(s || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').length
}

/**
 * 判两个角色卡是不是**同一个人**（名字不同也能认出来）。
 *
 * ## 为什么需要它（2026-11 第二十四轮）
 *
 * 玩家原话：「一问起名字就容易发生原本的人名无变化，且诞生一个新人物关系」。
 *
 * 上一轮只按**名字**去重。但模型在"问名字"这种节点上，
 * 会把同一个孩子写成「小满」→「诺姆」→「当表的孩子」→「小石头」——
 * 名字每次都不同，按名字永远抓不住。
 *
 * 而它会**留下指纹**：同一张卡重写一遍，描述与关系文案几乎逐字相同。
 *
 * ## ⚠️ 2026-11 第四轮：加占比闸，因为它把两个不同的人并成了一个
 *
 * 玩家截图报的：
 *
 * ```
 * 苏黎   原名 郑铖        ← 郑铖是另一个活着的人，不是她的旧名
 * 关长庚 前来催促定性的同级经理
 * ```
 *
 * 那一轮「登场人物」明明写着三个人：郑铖、苏黎、关长庚。
 * 但郑铖被判成苏黎，并进了别名表。
 *
 * 根因：`SAME_PERSON_LCS = 10` 只看**绝对长度**。而这两个人的描述里
 * 都写着「行政与法务联合核查室」「第 61 层·联合核查室」——
 * 十一个字的**机构名**，一命中就判定"同一段话"。
 *
 * 专有名词是最不该当指纹的东西：同一个部门的人本来就共享它。
 *
 * ## 现在的判据
 *
 * 描述那条要求**两条同时成立**：
 *
 *   1. 连续相同 ≥ 10 字（原判据）；
 *   2. 这段相同**占较短那段描述的 40% 以上**。
 *
 * 小满/小石头那种"整段重写"占比接近 100%，照样认得出；
 * 而两个不同部门的同事只共享一句环境描写，占比十几个百分点，判不中。
 *
 * 关系那条也收紧了：从"互相包含"改成"最长公共片段占较短那段 80% 以上"。
 * 「被拿捏把柄的核查对象」与「被拿捏把柄的核查对象·等待裁决」是同一个人，
 * 但「被拿捏的把柄」和「被拿捏把柄的核查对象」不是。
 */
export function looksLikeSamePerson(a: Character, b: Character): boolean {
  if (sameCharacterName(a.name, b.name)) return true

  const ra = String(a.relationship || '').trim()
  const rb = String(b.relationship || '').trim()
  if (ra.length >= SAME_PERSON_NOTE && rb.length >= SAME_PERSON_NOTE) {
    const shorterR = Math.min(runLength(ra), runLength(rb))
    const lr = longestCommonRun(ra, rb)
    if (lr >= SAME_PERSON_NOTE && shorterR > 0 && lr / shorterR >= 0.8) return true
  }

  const da = String(a.description || '').trim()
  const db = String(b.description || '').trim()
  if (da && db) {
    const shorterD = Math.min(runLength(da), runLength(db))
    const lcs = longestCommonRun(da, db)
    if (shorterD > 0) {
      /*
        两条路满足其一就认：

        1. **占比较高**（≥35%）：模型把整段重写了一遍。
           「小满」与「小石头」的描述各三十几字，共享 12 字的
           「穿一件大了两号的旧罩衫」，占比 36% —— 走这条。
        2. **绝对够长**（≥16 字）：哪怕占比不高，十六个连续汉字相同
           也不可能是巧合 —— 两个不同的人不会共享这么长的句子。

        ⚠️ 只共享机构名/地点（「行政与法务联合核查室」11 字、
        「第 61 层·联合核查室」）两条都不成立：占比十几个百分点、
        绝对长度不够 16。这正是把郑铖并进苏黎的那一条路。
      */
      if (lcs >= 16) return true
      if (lcs >= SAME_PERSON_LCS && lcs / shorterD >= 0.35) return true
    }
  }

  return false
}

/**
 * 这个名字像不像一句**称呼**，而不是名字。
 *
 * 「当表的孩子」—— 5 个字、带「的」，这是描述不是名字。
 * 「小石头」「炉边女人」—— 短、不带「的」，看着像称呼，但它们是**稳定的**，
 * 一直这么叫，也就等于名字了。
 *
 * 判据用在合并时：**用一个称呼去覆盖已有名字没有意义**，
 * 玩家卡片上写着「当表的孩子」，比写着「小满」更糟。
 * 所以这种不覆盖 —— 只合并，名字留原来那个。
 */
export function looksLikeEpithet(name: string): boolean {
  const n = String(name || '').trim()
  return n.length >= 4 && n.includes('的')
}

/**
 * 合并两张卡时，名字保留哪一个。
 *
 * 三条，按顺序：
 *  1. **本质同名**（只差括号注解 / 空白）→ 保留先出现的写法。
 *     「小满」与「小满（师父）」是同一个人同一个名字，后者只是带了注解，
 *     换过去没有意义，还会让玩家以为改了名。
 *  2. 新名字是一句**称呼**（「当表的孩子」）→ 保留旧的。
 *     用称呼覆盖名字只会让卡片更难看，而它并不携带新信息。
 *  3. 其余 → 采用新名字。那多半是他这一轮才说出口的真名，
 *     「问名字」这个动作的全部意义就在这里。
 */
export function pickSurvivingName(prevName: string, nextName: string): string {
  const prev = String(prevName || '').trim()
  const next = String(nextName || '').trim()
  if (!next) return prev
  if (!prev) return next
  if (sameCharacterName(prev, next)) return prev
  if (looksLikeEpithet(next)) return prev
  return next
}

/**
 * 把角色列表里**同一个人**的重复条目合成一条（存档迁移用）。
 *
 * ## 为什么需要它
 *
 * 修好 `addCharacter` 只挡得住**以后**；已经跑了几十轮的存档里，
 * 那几张重复的卡还在。玩家点开人物栏看到三张，会以为修了也没用。
 *
 * ## 合并规则
 *
 * - 后出现的那条覆盖先出现的字段（它通常更新）；
 * - **id 保留先出现的那条** —— 旧 id 已经被 `knownBy` / `dossiers` /
 *   历史里的称呼引用着，换 id 会让那些记忆全部对不上人；
 * - `name`：后出现的是**称呼**（「当表的孩子」）就保留原来的，
 *   否则采用新的（那多半是他刚说出口的真名）；
 * - `look` 只在后来那条**给了值**时才覆盖；
 * - 改了名就回调 `onRename`，由调用方把记忆里的键迁过去。
 *
 * 判"是不是同一个人"用 `looksLikeSamePerson`（名字 + 指纹），
 * 不用单纯的同名 —— 模型在"问名字"时会给出完全不同的名字。
 *
 * 幂等：同一份数据跑两次，结果一样。
 */
export function dedupeCharacters(
  list: Character[],
  onRename?: (oldName: string, newName: string) => void,
): Character[] {
  const out: Character[] = []
  for (const c of list) {
    if (!c || typeof c !== 'object') continue
    const hit = out.findIndex(x => x.id === c.id || looksLikeSamePerson(x, c))
    if (hit < 0) {
      out.push(c)
      continue
    }
    const prev = out[hit]
    const nextName = pickSurvivingName(prev.name, c.name)
    if (nextName && !sameCharacterName(prev.name, nextName)) onRename?.(prev.name, nextName)
    out[hit] = {
      ...prev,
      ...c,
      id: prev.id,
      look: c.look ?? prev.look,
      name: nextName || prev.name,
      // 旧名字进别名表（同 addCharacter）
      aka: [
        ...new Set([
          ...(prev.aka || []),
          ...(nextName && nextName !== prev.name ? [prev.name] : []),
          ...(c.aka || []),
        ]),
      ].filter(n => n && n !== (nextName || prev.name)),
    }
  }
  return out
}

const INITIAL_STATE = {
  attributeDefs: FALLBACK_ATTRIBUTES,
  resourceDefs: FALLBACK_RESOURCES,
  resources: resourceMap(FALLBACK_RESOURCES),
  aspects: emptyMap(FALLBACK_ATTRIBUTES),
  inventory: [],
  lores: [],
  rites: [],
  languages: [],
  characters: [],
  locations: [],
  unlockedDoors: [],
  stage: 'init',
  location: '',
  sceneId: undefined,
  time: {
    year: 1,
    month: 1,
    day: 1,
    hour: 9,
    minute: 0
  },
  identity: '',
  history: [],
  summary: '',
  memory: emptyMemory(),
  tags: [],
  isGameStarted: false,
  currentOptions: [],
  knownFacts: [],
  facts: [],
  readBooks: [],
  masteredLores: [],
  lastStateSnapshot: null,
  turnSnapshots: [],
  lastUsage: null,
  lastPromptParts: null,
  sessionUsage: EMPTY_USAGE,
  lastResponseModel: '',
  lastTurnTiming: null,
  story: {
    currentChapter: 1,
    completedEvents: [],
    activeEventId: null,
    flags: {},
    origin: null,
    childhood: null,
    uniqueTrait: null
  },
  playerName: '',
  playerGender: '',
  playerAppearance: '',
  playerAvatar: undefined,
  turnsSinceLastMajorEvent: 0
}

export const useGameStore = create<GameState>()(
  persist(
    (set) => ({
      ...INITIAL_STATE,

      initFromWorld: (world) => set(() => {
        const attributeDefs = world.attributes.length ? world.attributes : FALLBACK_ATTRIBUTES;
        const resourceDefs = world.resources.length ? world.resources : FALLBACK_RESOURCES;
        return {
          attributeDefs,
          resourceDefs,
          aspects: emptyMap(attributeDefs),
          resources: resourceMap(resourceDefs),
          /*
            起始时间由世界卡决定（2026-12）。见 `utils/gameTime.ts` ——
            在这之前所有世界都从 1-01-01 09:00 开始，而"1942 年冬的伦敦"
            这种卡一旦读到"1 年"，整个时代感就跑了。
          */
          time: resolveStartTime(world),
        };
      }),

      syncWorldDefs: (world) => set((state) => {
        const attributeDefs = world.attributes?.length ? world.attributes : FALLBACK_ATTRIBUTES;
        const resourceDefs = world.resources?.length ? world.resources : FALLBACK_RESOURCES;

        // 世界卡新增的属性补 0、新增的资源补初始值
        const aspects = { ...state.aspects };
        for (const d of attributeDefs) if (aspects[d.id] === undefined) aspects[d.id] = 0;
        const resources = { ...state.resources };
        for (const d of resourceDefs) if (resources[d.id] === undefined) resources[d.id] = d.initial;

        /*
          被世界卡**删掉**的属性/资源，数值原地留着不清理。
          理由：那是玩家的进度，而"定义"已经不在 `defs` 里了 ——
          渲染与结算都按 defs 走，孤儿值不会露出来；可万一玩家把属性改回来
          （编辑器里手滑删了又加），进度还在，不用从零开始。
        */
        return { attributeDefs, resourceDefs, aspects, resources };
      }),

      setPlayerProfile: (name, gender, appearance, avatar) => set({ playerName: name, playerGender: gender, playerAppearance: appearance, playerAvatar: avatar }),
      incrementTurnCounter: () => set((state) => ({ turnsSinceLastMajorEvent: state.turnsSinceLastMajorEvent + 1 })),
      resetTurnCounter: () => set({ turnsSinceLastMajorEvent: 0 }),

      setResources: (res) => set((state) => ({ resources: { ...state.resources, ...res } })),
      modifyResource: (key, amount) => set((state) => {
        const def = state.resourceDefs.find(d => d.id === key);
        let next = (state.resources[key] ?? 0) + amount;
        // 有上限的资源不允许溢出；下限统一为 0
        if (def && typeof def.max === 'number') next = Math.min(next, def.max);
        next = Math.max(0, next);
        return { resources: { ...state.resources, [key]: next } };
      }),
      setAspects: (aspects) => set((state) => ({ aspects: { ...state.aspects, ...aspects } })),

      addItem: (item) => set((state) => {
        const existingItemIndex = state.inventory.findIndex(i => i.id === item.id);
        if (existingItemIndex >= 0) {
          const newInventory = [...state.inventory];
          newInventory[existingItemIndex] = item;
          return { inventory: newInventory };
        }
        return { inventory: [...state.inventory, item] };
      }),
      removeItem: (itemId) => set((state) => ({ inventory: state.inventory.filter(i => i.id !== itemId) })),
      addCharacter: (char) => set((state) => {
        /*
          同一个角色可能被 AI 反复 ADD_CHARACTER，按 id 合并而不是堆重复条目。

          ⚠️ **只按 id 去重是不够的**（2026-11 第十一轮，玩家截图里两个「小满」）。

          id 是**模型自己编的**：它这一轮写 `xiao_man`、下一轮写 `xiaoman_pcj`，
          或者干脆用名字当中文 id。于是同一个角色被判成两个，
          人物栏里出现两张卡、各记一半经历 —— 而玩家看到的是"同一个人出现了两次"。

          ⚠️ **只按名字去重也不够**（2026-11 第二十四轮）。
          模型在"问名字"这种节点上会把同一个人写成「小满」→「诺姆」→
          「当表的孩子」→「小石头」，名字每次都不同。
          所以第三道看**指纹**（`looksLikeSamePerson`：关系文案互相包含 / 描述有长段重复）。

          命中就并进已有那条，**保留旧 id** ——
          因为旧 id 已经被 `knownBy` / `dossiers` / 历史里的称呼引用着了，
          换 id 会让那些记忆全部对不上人。
        */
        const byId = state.characters.findIndex(c => c.id === char.id);
        const idx = byId >= 0
          ? byId
          : state.characters.findIndex(c => looksLikeSamePerson(c, char));
        if (idx >= 0) {
          const prev = state.characters[idx];
          /*
            **改名**要不要落地？见 `pickSurvivingName` 的三条判据。
            要点是：称呼不覆盖名字，只差注解的同名不算改名，
            真名才落地 —— 而真名一落地，记忆里的键就必须跟着迁。
          */
          const nextName = pickSurvivingName(prev.name, char.name);
          const renamed = !sameCharacterName(prev.name, nextName);
          const merged = { ...prev, ...char, id: prev.id, name: nextName };
          /*
            ⚠️ `look` 是**浅合并里唯一的例外**（2026-10 第九轮）。

            `{ ...prev, ...char }` 在 `char.look === undefined` 时会把 `look`
            **显式赋成 undefined** —— 于是世界卡作者逐部件写好的外观被抹掉，
            立绘静默退回关键词推断。症状是"某个角色某一天忽然画得不像了"，
            而且极难联想到是这里。

            这种情形不是假设：提示词里虽然写了"已在出场角色档案中的角色不需要
            重复 ADD_CHARACTER"，但模型偶尔会照发；而它重新描述一个角色时
            **本来就不会带 `look`**（那是引擎的字段，不是它的）。

            所以 `look` 只在调用方**明确给了值**时才覆盖。
            `''` 是有意义的（"明确不要这件部件"），因此判据是 `undefined` 而非假值。
          */
          if (char.look === undefined) merged.look = prev.look;
          /*
            **头像同理，而且更要紧。**

            合并意味着"这是同一个人又登记了一次"，而模型在重新登记时
            会随手挑一个新头像 / 新外观 —— 因为那一轮它以为他是新角色。
            头像一换，玩家立刻觉得"换了个人"：立绘变了、颜色变了，
            而故事其实只是问到了一句名字。

            所以已有的头像与外观**优先保留**，只有旧的根本没设时才接受新的。
          */
          if (prev.avatar) merged.avatar = prev.avatar;
          else if (prev.avatarId) merged.avatarId = prev.avatarId;
          /*
            旧名字进别名表：改名之后，「小满的住处」这类按旧名归属的线索
            才不会从抽屉里消失；提示词里也能告诉模型"他以前被叫过什么"。
          */
          merged.aka = [
            ...new Set([
              ...(prev.aka || []),
              ...(prev.name !== nextName ? [prev.name] : []),
              ...(char.aka || []),
            ]),
          ].filter(n => n && n !== nextName);
          const next = [...state.characters];
          next[idx] = merged;
          return {
            characters: next,
            /*
              改名 = **身份迁移**，不只是改一个字符串。
              卷宗 / knownBy / bonds / affinity 全按名字做键，
              键不迁就等于把这个人从记忆里删掉：
              下一轮模型查「小石头」，查到一片空白，于是又把他当成第一次见面的人 ——
              而玩家看到的是"不但换了名字，还多了一条新人设"。
            */
            ...(renamed ? { memory: renameInMemory(state.memory, prev.name, nextName) } : {}),
          };
        }
        return { characters: [...state.characters, char] };
      }),
      /*
        `updateCharacter` 也要兜一道名字：
        `addCharacter` 已经在合并时保留了旧 id，但模型下一轮发
        `UPDATE_CHARACTER { id: "xiaoman_pcj" }` 时用的还是它自己编的那个 id ——
        于是这次更新会**打空**（id 找不到），人物的关系/状态永远停在第一次登场。

        判据按优先级：id 精确 → id 当成名字 → 更新内容里的 name。
        改名时同样要做记忆键迁移。
      */
      updateCharacter: (id, updates) => set((state) => {
        let target = id;
        if (!state.characters.some(c => c.id === id)) {
          const hit =
            state.characters.find(c => sameCharacterName(c.name, id))
            ?? (updates.name ? state.characters.find(c => sameCharacterName(c.name, String(updates.name))) : undefined);
          if (hit) target = hit.id;
        }
        const prev = state.characters.find(c => c.id === target);
        const nextName = updates.name != null ? String(updates.name).trim() : '';
        const survivor = prev && nextName ? pickSurvivingName(prev.name, nextName) : '';
        const renamed = Boolean(prev && survivor && !sameCharacterName(prev.name, survivor));
        // 名字若是称呼，就不要写进卡片（否则人物栏里会出现「当表的孩子」这种标题）
        const namePatch = updates.name != null && survivor && survivor !== nextName
          ? { ...updates, name: survivor }
          : updates;
        return {
          characters: state.characters.map(c => c.id === target ? { ...c, ...namePatch } : c),
          ...(renamed && prev ? { memory: renameInMemory(state.memory, prev.name, survivor) } : {}),
        };
      }),
      addLocationInfo: (loc) => set((state) => {
        const existingIndex = state.locations.findIndex(l => l.id === loc.id);
        if (existingIndex >= 0) {
          const newLocations = [...state.locations];
          newLocations[existingIndex] = { ...newLocations[existingIndex], ...loc };
          return { locations: newLocations };
        }
        return { locations: [...state.locations, loc] };
      }),
      addRite: (rite) => set((state) => ({ rites: [...state.rites, rite] })),
      addLanguage: (lang) => set((state) => ({ languages: [...state.languages, lang] })),
      unlockDoor: (door) => set((state) => ({ unlockedDoors: [...state.unlockedDoors, door] })),
      addTag: (tag) => set((state) => ({
        tags: state.tags.includes(tag) ? state.tags : [...state.tags, tag]
      })),
      setLocation: (loc) => set({ location: loc }),
      setScene: (sceneId) => set({ sceneId }),
      setTime: (time) => set((state) => {
        const next: GameTime = { ...state.time, ...time }
        /*
          ── 给了具体数字，模糊标签就作废（2026-12）──

          `label` 是"这个世界没有精确日历"的声明。一旦有人（AI 通过 SET_TIME、
          或者玩家手动改）给出了年/月/日，那条声明就不再成立了 ——
          继续显示「1950 年代的某个冬天」而实际已经是 1953 年，
          两边会打架，而且界面会一直停在那个冬天。

          只改 `hour/minute`（同一场戏里从下午写到傍晚）**不清** label：
          日期仍然模糊，那是正常的场景推进。
        */
        const gaveCalendar = time.year !== undefined
          || time.month !== undefined
          || time.day !== undefined
        if (gaveCalendar) next.label = undefined
        return { time: next }
      }),
      advanceTime: (minutes) => set((state) => {
        const newTime = { ...state.time };
        newTime.minute += minutes;
        while (newTime.minute >= 60) {
          newTime.minute -= 60;
          newTime.hour += 1;
        }
        while (newTime.minute < 0) {
          newTime.minute += 60;
          newTime.hour -= 1;
        }
        while (newTime.hour >= 24) {
          newTime.hour -= 24;
          newTime.day += 1;
        }
        while (newTime.hour < 0) {
          newTime.hour += 24;
          newTime.day -= 1;
        }
        // 简化历法：按 30 天一个月推进（世界卡可自行定义纪元，这里只保证单调递增）
        while (newTime.day > 30) {
          newTime.day -= 30;
          newTime.month += 1;
        }
        while (newTime.day < 1) {
          newTime.day += 30;
          newTime.month -= 1;
        }
        while (newTime.month > 12) {
          newTime.month -= 12;
          newTime.year += 1;
        }
        while (newTime.month < 1) {
          newTime.month += 12;
          newTime.year -= 1;
        }
        return { time: newTime };
      }),
      setIdentity: (identity) => set({ identity }),
      addHistory: (msg) => set((state) => ({ history: [...state.history, msg] })),
      clearHistory: () => set({
        history: [],
        summary: '',
        // 记忆与快照是**与历史绑定**的：清了历史却留着它们，
        // 下一局的开局会把上一局的关系与时间线当成"前情"注入
        memory: emptyMemory(),
        turnSnapshots: [],
        currentOptions: [],
      }),
      /*
        ⚠️ **必须过 `clipSummary`**（2026-11）。

        原先这里就是一句 `set({ summary })` —— 而 `summary` 每 6 轮被
        「在旧摘要基础上累加」一次、只增不减，且**每一轮整份塞进提示词**。
        一百轮之后它能到十万 token，把一轮输入撑到玩家说的「近十万 tok」。

        上限与截断策略见 `utils/memory.ts` 的 `SUMMARY_LIMIT`。
        放在 store 这一层而不是调用方：`updateSummary` 是全项目唯一的摘要写入口，
        三条路径（摘要 AI、纯文本兜底、人工编辑）都会经过它。
      */
      updateSummary: (summary) => set({ summary: clipSummary(summary) }),
      /*
        写入记忆时**顺手把当前地点补进地点树**。

        放在这里而不是调用方：`patchMemory` 是全项目唯一的记忆写入入口，
        放在这儿等于**所有路径都自动兜住**。摘要 AI 要同时交七样东西，
        最容易漏的就是地点 —— 而这一样恰好是机械可得的（`state.location` 每轮都准）。
      */
      patchMemory: (patch) => set((state) => ({
        memory: ensurePlace(mergeMemory(state.memory, patch), state.location),
      })),
      // 人工编辑走整体替换；normalize 一次是防止面板塞进坏数据（它是 React state，不是模型输出）
      setMemory: (memory) => set({ memory: normalizeMemory(memory) }),
      appendTimeline: (turn, text) => set((state) => ({
        // 与 patchMemory 同一套合并规则，所以同一轮再写一次是**覆盖**而不是追加两条
        memory: appendTimelineBeat(state.memory, turn, text),
      })),
      /*
        开局。

        ⚠️ 顺带拍一份 **turn 0 快照**（2026-11）。

        玩家要的是「用同一套配置重开一局」：第一幕生成得不好、或者想换个开局角度，
        而「回到上几轮」只能回到第 1 轮之后 —— 开局那一幕本身永远回不去，
        只能退回标题、重新选世界、重新配主角、重新分配属性点。

        这里在 isGameStarted 变 true 的那一刻（也就是 SessionSetup 已经把
        世界卡、主角档案、背景、属性点、开局物品、在场角色全部写完之后）
        把状态整份拍下来。之后「回到开局」= 还原这份快照 + 清历史 + 重新生成第一幕。

        会话配置本身（世界卡 / 主角 / 背景选择）不在快照里 —— 它们在 session store，
        还原时压根不动，所以"同样的配置"是天然成立的。

        ## 两个必须守住的点

        1. **`historyLength` 写死 0，不能用 `state.history.length`。**
           锚点的语义是"第一幕生成之前"，那时历史一定是空的。跟着实际长度走，
           万一进来的这一刻历史还没清（异常路径、或旧实现把「继续」错当成「开局」），
           就会拍出一份"自称开局的第 N 轮快照" —— 回到开局直接接在第 N 轮后面写。

        2. **这个动作只能给新开局用。**
           它会把 `turnSnapshots` 整个换掉。续玩已有存档走 `resumeGame`，
           那边一个字节都不碰 —— 这里再垫一道守卫（见下），
           让"误用"的代价从"毁掉整条回溯链"降到"什么都不会发生"。
      */
      startGame: () => set((state) => {
        /*
          守卫：链上已经有轮次快照，说明这一局正在玩。
          此时把链换成孤零零一个 turn 0，就是玩家 2026-11 遇到的那件事
          （「载入存档后只能选回到开局了」）—— 而新开局走不到这里，
          因为新开局之前一定先过 `resetGame()`，那时链是空的。

          宁可让这一次"开局"什么都不拍，也不要静默毁掉几十轮的可回溯性。
        */
        if (state.turnSnapshots.some(s => s.turn > 0)) return { isGameStarted: true }
        return {
          isGameStarted: true,
          turnSnapshots: [snapshotOf(state, 0, [], 0)],
        }
      }),
      /*
        续玩。**不碰任何数据**。

        存档（history、数值、快照链、摘要、记忆）本来就一直在 localStorage 里，
        「继续」唯一要做的事就是把界面切回游戏。原先这里调的是 `startGame()`，
        于是每从标题页续一次，快照链就被抹成一份孤零零的 turn 0 ——
        而那份 turn 0 还带着当时的 historyLength，连"回到开局"都是假的
        （2026-11 玩家报：「载入存档后只能选回到开局了」）。
      */
      resumeGame: () => set({ isGameStarted: true }),
      resetGame: (opts) => set({ ...INITIAL_STATE, isGameStarted: opts?.keepStarted === true }),
      returnToTitle: () => set({ isGameStarted: false }),

      setStoryState: (storyUpdate) => set((state) => ({ story: { ...state.story, ...storyUpdate } })),
      completeEvent: (eventId) => set((state) => ({
        story: {
          ...state.story,
          completedEvents: state.story.completedEvents.includes(eventId)
            ? state.story.completedEvents
            : [...state.story.completedEvents, eventId],
          activeEventId: null
        }
      })),
      setOrigin: (origin) => set((state) => ({ story: { ...state.story, origin } })),
      addFact: (fact) => set((state) => {
        const factId = typeof fact === 'string' ? fact : fact.id;
        if (state.knownFacts.includes(factId)) {
          // 已知线索但这次带来了更完整的对象 → 更新描述
          if (typeof fact !== 'string') {
            const idx = state.facts.findIndex(f => f.id === factId);
            if (idx >= 0) {
              const next = [...state.facts];
              next[idx] = { ...next[idx], ...fact };
              return { facts: next };
            }
            return { facts: [...state.facts, fact] };
          }
          return state;
        }

        const newFacts = typeof fact === 'string' ? state.facts : [...state.facts, fact];

        return {
          knownFacts: [...state.knownFacts, factId],
          facts: newFacts
        };
      }),
      markBookAsRead: (bookId) => set((state) => {
        if (state.readBooks.includes(bookId)) return state;
        return { readBooks: [...state.readBooks, bookId] };
      }),
      markLoreAsMastered: (lore) => set((state) => {
        const loreId = typeof lore === 'string' ? lore : lore.id;
        if (state.masteredLores.includes(loreId)) return state;

        const newLores = typeof lore === 'string' ? state.lores : [...state.lores, lore];

        return {
          masteredLores: [...state.masteredLores, loreId],
          lores: newLores
        };
      }),
      setCurrentOptions: (options) => set({ currentOptions: options }),

      // —— C9：成本可见 ——
      recordUsage: (usage) => set((state) => ({
        // 打上发生时刻：峰谷价按下单时那一刻算，不是按"看工具条的时候"算
        lastUsage: addUsage(state.lastUsage || EMPTY_USAGE, { ...usage, at: usage.at ?? Date.now() }),
        sessionUsage: addUsage(state.sessionUsage || EMPTY_USAGE, { ...usage, at: usage.at ?? Date.now() }),
      })),
      clearLastUsage: () => set({ lastUsage: null }),
      setPromptParts: (parts) => set({ lastPromptParts: parts }),
      recordResponseModel: (model) => set({ lastResponseModel: String(model || '') }),
      recordTurnTiming: (timing) => set({ lastTurnTiming: timing }),
      // 复制一份而不是直接写 EMPTY_USAGE：共享同一个对象引用时，
      // 任何一处误改都会污染"零值"这个全局常量
      resetSessionUsage: () => set({ sessionUsage: { ...EMPTY_USAGE }, lastUsage: null }),

      // —— B8：回溯 ——
      pushTurnSnapshot: (turn, playerAction) => set((state) => {
        const turnIndex = Math.max(1, Math.floor(turn) || 1)
        const historyLength = state.history.length
        const prev = state.turnSnapshots.length
          ? state.turnSnapshots[state.turnSnapshots.length - 1]
          : null

        /*
          上一轮那份快照声称的长度如果比现在还长，说明**历史被外部截短过**
          （手动清史、导入存档、旧版归档……）。那些旧快照描述的历史已经不存在了，
          留着它们会让重放整体错位（校验会一路失败）。
          直接丢弃整条链、从现在重新开始 —— 代价是"更早的轮回不去了"，
          而那本来就已经是事实（历史都不在了）。

          ⚠️ **但 turn 0（开局锚点）要留下**：它描述的从来不是"某段历史"，
          而是"第一幕生成之前"。它和后来那些被截短的轮次没有依赖关系，
          留着它，玩家清过历史之后仍然能用「回到开局」重开这一局。
        */
        const truncated = !!prev && prev.historyLength > historyLength
        const base = truncated
          ? state.turnSnapshots.filter(s => s.turn === 0)
          : state.turnSnapshots

        /*
          ⚠️ 起算点用**上一轮快照记录的绝对长度**，绝不能用 `slice(-2)` 之类的写法。
          一轮里 history 到底追加几条**是不确定的**：玩家的行动 + AI 的叙事，
          再加上 handleStateChanges 写的那一条「状态变更」系统消息（0~1 条），
          有时甚至只有叙事的 1 条（开局那一轮没有玩家行动）、
          或者一条都没有（重复提交同一轮）。用固定条数去切，
          短的那一轮会把上一轮的叙事**重复计入**，重放出来的历史就多出一段。
        */
        const start = truncated ? 0 : (prev?.historyLength ?? 0)
        const historyDelta = historyLength > start ? state.history.slice(start) : []

        /*
          深拷贝仍然必要：`characters` 里的元素、`story.flags` 这类嵌套对象
          会被 AI 就地合并（UPDATE_CHARACTER），只存引用的话快照会**跟着未来一起变**，
          回溯就成了"回到现在"。JSON 往返是最省事且够用的深拷贝（全是纯 JSON 值）。
        */
        const snapshot = snapshotOf(state, turnIndex, historyDelta, historyLength, playerAction)

        /*
          ── 同一轮被拍两次：**合并 delta，不要覆盖**（2026-12）──

          什么时候会拍两次：React StrictMode 会把「历史为空就自动开演」那个
          effect 跑两遍（开发期），或者玩家很快点了两次重试。

          覆盖的后果很具体：第二次拍的时候 `prev` 就是这一轮自己，
          `start = prev.historyLength` 已经等于当前长度，于是
          `historyDelta` 变成空数组或只剩尾巴 —— 而 `historyLength` 还是全长。
          之后 `locateByContent` 拿一条残缺的 delta 去匹配，会命中靠后的位置，
          切出一段**比目标轮更长**的历史。

          玩家看到的就是：数值回到第 N 轮了，界面上的正文还停在 N+3 轮。

          合并的规则：这一轮的 delta 应该覆盖 `[start, start+delta)` 这一段，
          新拍的那次从 `prev.historyLength - prevDelta.length` 开始接。
          简单起见——两次拍的起点相同（都是"这一轮开始时的长度"），
          直接取**更长的那份**即可。
        */
        const prevSameTurn = base.find(s => s.turn === turnIndex)
        if (prevSameTurn) {
          /*
            ── 同一轮被拍两次：把两份 delta **拼起来**（2026-12）──

            StrictMode 下这一轮会被拍两次：
              第一次：prev=turn0(len 0)，history=2 → delta 覆盖 [0,2)
              第二次：prev=turn1(len 2)，history=4 → delta 覆盖 [2,4)

            原来的代码是"用新的覆盖旧的"，于是快照里只剩 [2,4) 那两条 ——
            而 `historyLength` 是 4。这一轮的记忆**少了前半段**。

            后果就是玩家报的那句「返回前面几轮时已有的结算消失」：
            重放时从残缺的 delta 定位，切出来的历史少几条，
            少掉的往往正好是那一轮的「状态变更」系统消息。

            正确做法是取并集：前一份的 delta + 中间缺口 + 这一份的 delta。
            中间缺口从活历史里补（那段还在，任何回溯都不会动它）。
          */
          const prevDelta = prevSameTurn.historyDelta ?? []
          const prevStart = prevSameTurn.historyLength - prevDelta.length
          const newStart = historyLength - historyDelta.length
          if (prevStart < newStart) {
            const gap = state.history.slice(prevStart + prevDelta.length, newStart)
            snapshot.historyDelta = [...prevDelta, ...gap, ...historyDelta]
          }
        }

        const kept = base.filter(s => s.turn !== turnIndex)
        kept.push(snapshot)
        kept.sort((a, b) => a.turn - b.turn)
        /*
          ⚠️ **turn 0（开局前）永远不裁**，其余仍按最近 MAX_TURN_SNAPSHOTS 轮保留。

          原先这里是 `kept.slice(-MAX_TURN_SNAPSHOTS)` —— 那会把链首的
          turn 0 一起切掉，玩到六十几轮之后「回到开局」就消失了，
          而且没有任何提示（下拉里那一项凭空不见）。
          开局快照是整个功能里**唯一**能回到第一幕的锚点，一条都不能丢。
        */
        const opening = kept.filter(s => s.turn === 0)
        const older = kept.filter(s => s.turn !== 0).slice(-Math.max(0, MAX_TURN_SNAPSHOTS - opening.length))
        const trimmed = [...opening, ...older].sort((a, b) => a.turn - b.turn)
        return { turnSnapshots: trimmed }
      }),

      /*
        ── 把某一轮快照的状态刷成当前值（2026-12）──

        玩家原话：「结算失败后重新结算，就算成功了，回到前几轮功能里也没有那一轮」。

        流程：叙事成功 → 结算失败（内层 catch 吃掉，不抛出）→ `pushTurnSnapshot`
        照常执行，拍下的是**结算失败那一刻**的状态（数值没变）。之后玩家点
        「只重试结算」成功，数值变了，但快照还是那份旧的 ——
        回溯到这一轮，得到的是"没结算"的数值。

        只更新状态字段：`historyDelta` / `historyLength` / `playerAction`
        **原样保留**。它们用于重放历史，重算会把 delta 洗成空数组
        （`pushTurnSnapshot` 对已存在的那一轮做 `slice(historyLength)` 就是空），
        那样回溯反而坏了。
      */
      refreshTurnSnapshot: (turn) => set((state) => {
        const i = state.turnSnapshots.findIndex(s => s.turn === turn)
        if (i < 0) return state
        const old = state.turnSnapshots[i]
        const fresh = snapshotOf(
          state, turn, old.historyDelta ?? [], old.historyLength, old.playerAction,
        )
        const next = state.turnSnapshots.slice()
        next[i] = fresh
        return { turnSnapshots: next }
      }),

      rewindTo: (turnIndex) => {
        let ok = false
        /*
          用 set 回调里的 state 找快照（而不是 useGameStore.getState()）：
          后者是**在 store 自己的初始化表达式里引用 store 自身**，
          TypeScript 会因此推断出循环类型，把整个 store 的类型变成 any ——
          然后所有消费方（组件、hook）的 infer 全部塌掉（实测报了 60 多处 TS7006）。
          set 回调里的 state 就是"此刻"的状态，语义完全一样。
        */
        set((state) => {
          const target = state.turnSnapshots.find(s => s.turn === turnIndex)
          if (!target) return state

          /*
            turn 0 是"第一幕生成之前"这个时刻，只有真正的开局锚点配得上它。
            假锚点（`historyLength > 0`）在 `replayHistory` 里会被当成
            "截断当前历史到 N 条"，还原出来是一段中局历史 —— 也就是
            「回到开局」之后接着第 N 轮写。这里直接判失败，让调用方如实报错。
          */
          if (turnIndex === 0 && !isOpeningSnapshot(target)) return state

          const history = replayHistory(state.turnSnapshots, turnIndex, state.history)
          // 重放不出来的（快照链断了一环）宁可什么都不做，也不拿错位的历史冒充过去
          if (!history) return state

          ok = true
          return {
            ...snapshotToState(target, history),
            // 快照按轮次升序，切片即可丢掉"被取消的未来"
            turnSnapshots: state.turnSnapshots.filter(s => s.turn <= turnIndex),
            // 回溯后不存在"上一轮快照"这种东西了：留着它会让"重新生成"
            // 把状态还原到**回滚之前**的那一轮
            lastStateSnapshot: null,
            isGameStarted: true,
          }
        })
        return ok
      },

      saveSnapshot: () => set((state) => {
        const snapshot = {
          resources: state.resources,
          aspects: state.aspects,
          inventory: state.inventory,
          lores: state.lores,
          rites: state.rites,
          languages: state.languages,
          characters: state.characters,
          locations: state.locations,
          unlockedDoors: state.unlockedDoors,
          stage: state.stage,
          location: state.location,
          time: state.time,
          identity: state.identity,
          history: state.history,
          summary: state.summary,
          // 记忆也必须进"重新生成"的快照：否则重试时叙事退回了，
          // 而关系/时间线还留着上一次生成的内容（玩家会看到两套事实并存）
          memory: state.memory,
          tags: state.tags,
          story: state.story,
          currentOptions: state.currentOptions,
          isGameStarted: state.isGameStarted,
          knownFacts: state.knownFacts,
          facts: state.facts,
          readBooks: state.readBooks,
          masteredLores: state.masteredLores
        };
        return { lastStateSnapshot: JSON.parse(JSON.stringify(snapshot)) };
      }),

      restoreSnapshot: () => set((state) => {
        if (!state.lastStateSnapshot) return state;
        const restored = { ...state.lastStateSnapshot, lastStateSnapshot: null };
        /*
          连同快照一起把"指向未来"的轮次快照裁掉。
          "重新生成"会把 history 退回上一轮之前，而 turnSnapshots 里还留着
          那一轮的快照 —— 那份快照对应的历史已经不存在了，
          留着它会让回溯下拉里出现一个**点不动的选项**（点了什么都不发生）。
        */
        const turns = countTurns(restored.history ?? state.history)
        return {
          ...restored,
          turnSnapshots: state.turnSnapshots.filter(s => s.turn <= turns),
        };
      })
    }),
    {
      name: 'pale-notes-storage',
      storage: createJSONStorage(() => localStorage),
      /*
        存档结构版本。
        v2（2026-11 第十一轮）：角色按**名字**去重。
        v3（2026-11 第二十四轮）：角色按**指纹**去重（名字 + 关系文案 + 描述长段）。
            并把被合并掉的名字在 `dossiers` / `knownBy` / `bonds` / `affinity`
            里的键一起迁过去。

        ⚠️ 加 version 之前的旧存档 version 是 0，所以这里写 `version: 3`
        会让它们**全部**走一次 migrate —— 这正是我们要的：
        「问名字」那个 bug 已经在玩家存档里造出好几张卡了（「小满」「诺姆」
        「当表的孩子」「小石头」全是同一个孩子），不重跑一次迁移，它们不会自己合起来。

        迁移必须是**幂等**的（重复跑结果一样），否则刷新两次就把人并乱了。
      */
      version: 3,
      migrate: (persisted) => {
        const state = persisted as { characters?: Character[]; memory?: StoryMemory } | undefined
        if (!state || typeof state !== 'object') return state as never
        if (Array.isArray(state.characters)) {
          /*
            合并时顺手**迁移记忆键**：被合并掉的那个名字，在
            `dossiers` / `knownBy` / `bonds` 里还挂着一份东西。
            只改 characters 不改记忆，等于把那个人的经历留在一个
            已经不存在的名字下面 —— 下一轮模型查新名字，查到空白，
            又把他当陌生人。那正是这一轮要修的病。
          */
          state.characters = dedupeCharacters(state.characters, (oldName, newName) => {
            state.memory = renameInMemory(state.memory, oldName, newName)
          })
        }
        return state as never
      },
      partialize: (state) => {
        // 不持久化 isGameStarted，保证刷新后总是回到标题页；世界卡配置由 session store 从 IndexedDB 恢复
        // lastUsage 只是"上一轮"的瞬时数字（刷新后没有"上一轮"了），
        // 连同 lastStateSnapshot 一起排除；sessionUsage / memory / turnSnapshots
        // 则必须落盘 —— 它们就是存档本身的一部分。
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { isGameStarted, lastStateSnapshot, lastUsage, lastPromptParts, ...rest } = state
        return rest
      }
    }
  )
)
