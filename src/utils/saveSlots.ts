import { createKVStore } from '@/utils/idb'
import {
  applySave,
  collectSave,
  reconcileGameState,
  SAVE_FORMAT,
  SAVE_VERSION,
  STORAGE_KEYS,
  type SaveFile,
} from '@/utils/saveFile'

/*
  ── 多存档槽：为什么不是"再多存几个 localStorage 键" ─────────────

  一局存档的真实大小远超直觉：
    · localStorage 里热历史 + 角色 + 记忆        几百 KB
    · IndexedDB 里的归档历史（长局前面几百轮）     可能是几 MB

  后者才是大头。localStorage 总共 5 MB，存第二个槽就会把第一个挤掉，
  而且挤掉的方式是**静默失败**（`saveFile.ts` 开头那段讲过）。
  所以槽只能放 IndexedDB。

  ## 一个槽 ≠ 一个 localStorage 快照

  槽里装的是 `collectSave()` 的产物 —— 也就是「导出存档」那个文件的
  内存版。它已经包含 localStorage 四个 store + IndexedDB 归档。
  切换槽 = 把它喂给 `applySave()`，和导入一个文件是**同一条代码路径**。

  这么做不是为了省事，是为了让两种操作的可信度一致：
  「从文件导入」被玩家验证了半年，「切槽」用同一套逻辑，
  就不会出现"导入好使、切槽丢档"这种双子 bug。

  ## 为什么槽不会每轮自动更新

  写一整个槽要序列化几 MB 再写盘，每轮都做会把回合拖慢。
  自动更新只在**切走的时候**做一次（见 `switchToSlot`），
  其余时候靠玩家主动「保存」。
  代价是切走之前的进度才安全 —— 这一点在界面上要写明。

  ## 老玩家的迁移

  第一次打开这一版的人，进度是"不在任何槽里"的裸状态。
  这时候如果他点「新建空槽」，当前进度就再也找不回来。
  所以 `ensureFirstSlot()` 在面板打开时把当前进度**自动收成第一个槽**。
  宁可多一个"未命名"的槽，也不能让一次误点抹掉几十轮。
*/

const SLOT_PREFIX = 'slot:'
const INDEX_KEY = 'slots:index'

/**
 * 「当前在哪个槽」记在 localStorage。
 *
 * 不记在 IndexedDB 里，是因为 APK 那边有个 `ls-backup.json` 镜像会备份
 * localStorage —— 这个记号跟着备份走，换机恢复后能对上号。
 */
const ACTIVE_KEY = 'pale-notes-active-slot'

/** 切槽后要不要直接进游戏（reload 会把这些运行时状态清掉） */
const AUTO_ENTER_KEY = 'pale-notes-auto-enter'

const store = createKVStore('pale-notes-saves', 'slots')

export interface SlotSummary {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  /** 世界名 / 主角名 / 消息数，从存档里抽出来的展示字段 */
  worldTitle?: string
  playerName?: string
  /** 已完成的回合数（assistant 条数） */
  turns: number
  /** 归档里的旧消息条数（长局才不为 0） */
  archived: number
  /** 序列化后的字节数，用来显示"这个槽多大" */
  bytes: number
}

let cache: SlotSummary[] | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      /* 订阅者自己的问题 */
    }
  }
}

export function subscribeSlots(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

async function readIndex(): Promise<SlotSummary[]> {
  if (cache) return cache
  try {
    const raw = await store.get<SlotSummary[]>(INDEX_KEY)
    cache = Array.isArray(raw) ? raw : []
  } catch {
    cache = []
  }
  return cache
}

async function writeIndex(list: SlotSummary[]): Promise<void> {
  cache = list
  emit()
  try {
    await store.set(INDEX_KEY, list)
  } catch (err) {
    console.warn('[slots] 写入槽索引失败：', err)
  }
}

export function getSlotList(): SlotSummary[] {
  return cache ? [...cache] : []
}

export async function loadSlotList(): Promise<SlotSummary[]> {
  const list = await readIndex()
  emit()
  return [...list]
}

/* ────────────────────── 当前槽 ────────────────────── */

export function getActiveSlotId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_KEY)
  } catch {
    return null
  }
}

export function setActiveSlotId(id: string | null): void {
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id)
    else localStorage.removeItem(ACTIVE_KEY)
  } catch { /* 隐私模式下写不了，槽照样能用，只是记不住"上次在哪" */ }
}

/* ────────────────────── 从存档里抽摘要 ────────────────────── */

function summarize(save: SaveFile, name: string, id: string, prev?: SlotSummary): SlotSummary {
  const gameState = (save.data?.[STORAGE_KEYS.game] as any)?.state ?? {}
  const sessionState = (save.data?.[STORAGE_KEYS.session] as any)?.state ?? {}
  const history: any[] = Array.isArray(gameState.history) ? gameState.history : []
  const turns = history.filter(h => h?.role === 'assistant').length
  const archivedMsgs = save.archive?.messages?.length ?? 0

  return {
    id,
    name,
    createdAt: prev?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    worldTitle: sessionState?.world?.title || save.meta?.worldTitle || undefined,
    playerName: gameState?.playerName || save.meta?.playerName || undefined,
    turns,
    archived: archivedMsgs,
    bytes: new Blob([JSON.stringify(save)]).size,
  }
}

/**
 * 默认名字：世界名 + 轮数。
 *
 * 「第 3 轮」比「存档 2」有用得多 —— 玩家在一堆槽里找的是
 * "那个我在雾都第三天的档"，不是一个编号。
 */
export function defaultSlotName(sum: Pick<SlotSummary, 'worldTitle' | 'playerName' | 'turns'>): string {
  const parts: string[] = []
  if (sum.worldTitle) parts.push(sum.worldTitle)
  else if (sum.playerName) parts.push(sum.playerName)
  if (sum.turns > 0) parts.push(`第 ${sum.turns} 轮`)
  return parts.join(' · ') || '未命名存档'
}

/* ────────────────────── 读写一个槽 ────────────────────── */

export async function readSlot(id: string): Promise<SaveFile | null> {
  try {
    const v = await store.get<SaveFile>(SLOT_PREFIX + id)
    if (!v || v.format !== SAVE_FORMAT) return null
    return v
  } catch {
    return null
  }
}

async function writeSlotFile(id: string, save: SaveFile): Promise<void> {
  await store.set(SLOT_PREFIX + id, save)
}

/**
 * 把**当前进度**写进一个槽。`id` 省略时新建一个。
 *
 * 这个函数是整套东西的地基：切走之前、手动保存、另存为，走的都是它。
 */
export async function saveCurrentToSlot(id?: string | null, name?: string): Promise<SlotSummary> {
  /*
    `includeDeviceSettings: false` —— 槽只装"这一局"。

    模型设置、教程状态属于这台设备，不该跟着存档走：
    否则切回一个旧槽会把当前用的 key 换掉，而界面上不会说一句话。
    详见 `saveFile.ts` 里 `RUN_KEYS` 那段。
  */
  const save = await collectSave({ includeDeviceSettings: false })
  const list = await readIndex()
  const targetId = id || newSlotId()
  const prev = list.find(s => s.id === targetId)

  const sum = summarize(save, '', targetId, prev)
  sum.name = name || prev?.name || defaultSlotName(sum)

  await writeSlotFile(targetId, save)
  const next = prev
    ? list.map(s => (s.id === targetId ? sum : s))
    : [...list, sum]
  await writeIndex(next)
  return sum
}

function newSlotId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export async function renameSlot(id: string, name: string): Promise<void> {
  const list = await readIndex()
  const clean = name.trim().slice(0, 40)
  if (!clean) return
  await writeIndex(list.map(s => (s.id === id ? { ...s, name: clean } : s)))
}

export async function deleteSlot(id: string): Promise<void> {
  const list = await readIndex()
  await writeIndex(list.filter(s => s.id !== id))
  try {
    await store.del(SLOT_PREFIX + id)
  } catch { /* 索引里没了就行 */ }
  if (getActiveSlotId() === id) setActiveSlotId(null)
}

/** 复制一个槽（"在这里试个别的走法，不想毁了原档"） */
export async function duplicateSlot(id: string): Promise<SlotSummary | null> {
  const save = await readSlot(id)
  const list = await readIndex()
  const src = list.find(s => s.id === id)
  if (!save || !src) return null

  const newId = newSlotId()
  const sum = summarize(save, `${src.name} 副本`, newId)
  await writeSlotFile(newId, save)
  await writeIndex([...list, sum])
  return sum
}

/* ────────────────────── 切换 ────────────────────── */

export interface SwitchResult {
  ok: boolean
  error?: string
  /** 切换后是否应该自动进游戏（调用方拿去 reload） */
  autoEnter?: boolean
}

/**
 * 切到另一个槽。
 *
 * 顺序不能反：**先把当前进度写回原槽，再覆盖**。
 * 反过来就是"覆盖完才发现原来那局没保存"—— 那一局从此只在内存里，
 * 而接下来就 reload 了。
 *
 * 写回失败时**不继续**：宁可让玩家看到"存不下"，也不要让他在
 * 毫不知情的情况下丢掉当前这局。
 */
export async function switchToSlot(id: string): Promise<SwitchResult> {
  const active = getActiveSlotId()
  const list = await readIndex()
  const target = list.find(s => s.id === id)
  if (!target) return { ok: false, error: '这个存档已经不存在了' }

  if (active && active !== id && list.some(s => s.id === active)) {
    try {
      await saveCurrentToSlot(active)
    } catch (err) {
      return {
        ok: false,
        error: `当前进度写不进存档槽，为防丢档已取消切换：${(err as Error)?.message || err}`,
      }
    }
  }

  const save = await readSlot(id)
  if (!save) return { ok: false, error: '这个存档内容读不出来（索引还在，内容缺失）' }

  // 版本护栏：比当前程序新的存档不认，防止切出一个半坏的局
  if (typeof save.version === 'number' && save.version > SAVE_VERSION) {
    return { ok: false, error: `这个存档来自更新的版本（v${save.version}），请先更新页面` }
  }

  const r = await applySave(save)
  if (!r.ok) return { ok: false, error: r.error || '写入失败' }

  setActiveSlotId(id)
  try { sessionStorage.setItem(AUTO_ENTER_KEY, '1') } catch { /* 无所谓 */ }
  return { ok: true, autoEnter: true }
}

/** reload 之后由 App 读一次：这个标记表示"刚切过槽，直接进游戏" */
export function consumeAutoEnter(): boolean {
  try {
    const v = sessionStorage.getItem(AUTO_ENTER_KEY)
    if (v) sessionStorage.removeItem(AUTO_ENTER_KEY)
    return v === '1'
  } catch {
    return false
  }
}

/* ────────────────────── 迁移 ────────────────────── */

/**
 * 保证"至少有一个槽装着当前进度"。
 *
 * 什么时候需要：老玩家升级到这一版，进度在 localStorage 里但没有槽。
 * 这时槽列表是空的，而他点任何一个槽都会覆盖当前进度。
 *
 * 只在**没有任何槽**时动手 —— 有槽但当前进度不属于任何一个槽的情况
 * （比如刚导入了一个文件）不去猜，那属于玩家自己的选择。
 */
export async function ensureFirstSlot(): Promise<SlotSummary | null> {
  const list = await readIndex()
  if (list.length > 0) return null

  // 没有任何进度就别造空槽 —— 空槽会让"继续游戏"的入口看起来可用
  let hasProgress = false
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.game)
    const state = raw ? JSON.parse(raw)?.state : null
    hasProgress = Array.isArray(state?.history) && state.history.length > 0
  } catch { /* 读不着就当没有 */ }

  if (!hasProgress) return null

  const sum = await saveCurrentToSlot(null)
  setActiveSlotId(sum.id)
  return sum
}

/* ────────────────────── 体积 ────────────────────── */

export function humanBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

export function relativeTime(ts: number): string {
  const d = Date.now() - ts
  if (d < 60_000) return '刚刚'
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`
  if (d < 7 * 86_400_000) return `${Math.floor(d / 86_400_000)} 天前`
  const t = new Date(ts)
  return `${t.getMonth() + 1} 月 ${t.getDate()} 日`
}

/** 仅供测试 */
export function __resetSlotCache(): void {
  cache = null
}

/**
 * 仅供测试：把槽的存储清空。
 *
 * 为什么需要单独一个：`__resetSlotCache()` 只清内存里的索引副本，
 * 底下那个 KVStore 里还留着数据。node 环境下 KVStore 会降级成内存 Map，
 * 而那个 Map 活在模块闭包里，测试之间会串 —— 于是第二个用例一开始
 * 就看见第一个用例留下的槽。
 */
export async function __clearAllSlots(): Promise<void> {
  cache = []
  try {
    await store.clear()
  } catch { /* 清不掉就算了，测试里最多多条脏数据 */ }
  setActiveSlotId(null)
}

/** 仅供测试：直接写一个原始槽文件（用来构造"版本太新"这类边界） */
export async function __putSlotRaw(id: string, save: SaveFile): Promise<void> {
  await writeSlotFile(id, save)
  const list = await readIndex()
  const sum = summarize(save, `raw-${id}`, id)
  await writeIndex([...list.filter(s => s.id !== id), sum])
}

export { reconcileGameState }
