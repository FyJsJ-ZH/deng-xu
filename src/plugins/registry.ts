import { createKVStore } from '@/utils/idb'
import type { DxPlugin, PluginKind } from './types'

/*
  ── 为什么源码要跟索引分开存 ────────────────────────────────────

  一个双马尾就 1.85 MB。面板每次打开都要列一遍装了什么，
  如果列表和源码存在同一个键里，光是"打开插件页"就得从 IndexedDB
  读 2 MB 出来再解析 —— 手机上能卡出半秒白屏。

  所以拆成两个键：

    `plugins:meta`        —— 小，只有名字/开关/时间。面板只读这个。
    `plugin:<id>:code`    —— 大，只有真要执行时才取。

  这一条是那次「有时会有异常的卡顿」之后学乖的：
  凡是"列表页不需要的字节"，就别让它进列表页的读取路径。
*/

const META_KEY = 'plugins:meta'
const CODE_PREFIX = 'plugin:'

const store = createKVStore('pale-notes-plugins', 'plugins')

/** 元数据（不含 code）—— 面板和启动加载都读它 */
export type PluginMeta = Omit<DxPlugin, 'code'>

let cache: PluginMeta[] | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const fn of listeners) {
    try {
      fn()
    } catch {
      /* 监听者自己炸了不该影响别人 */
    }
  }
}

export function subscribePlugins(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

async function readMeta(): Promise<PluginMeta[]> {
  if (cache) return cache
  try {
    const raw = await store.get<PluginMeta[]>(META_KEY)
    cache = Array.isArray(raw) ? raw : []
  } catch {
    // IndexedDB 挂了（隐私模式、配额满）—— 退化成"这次会话里没有插件"，
    // 而不是让整个面板报错。装不了就是装不了，说清楚就行。
    cache = []
  }
  return cache
}

async function writeMeta(list: PluginMeta[]): Promise<void> {
  cache = list
  emit()
  try {
    await store.set(META_KEY, list)
  } catch (err) {
    console.warn('[plugins] 写入插件索引失败：', err)
  }
}

/** 同步取一份快照给 React 用（首帧可能是空数组，等 `loadPluginList()` 回填） */
export function getPluginList(): PluginMeta[] {
  return cache ? [...cache] : []
}

export async function loadPluginList(): Promise<PluginMeta[]> {
  const list = await readMeta()
  emit()
  return [...list]
}

/** 读源码。找不到时返回空串 —— 索引和源码不同步时应该表现为"这个插件是坏的" */
export async function readPluginCode(id: string): Promise<string> {
  try {
    return (await store.get<string>(CODE_PREFIX + id)) ?? ''
  } catch {
    return ''
  }
}

function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export async function addPlugin(input: {
  name: string
  version?: string
  kind: PluginKind
  code: string
  enabled?: boolean
}): Promise<PluginMeta> {
  const meta: PluginMeta = {
    id: newId(),
    name: input.name || '未命名插件',
    version: input.version || '',
    kind: input.kind,
    enabled: input.enabled !== false,
    addedAt: Date.now(),
  }
  await store.set(CODE_PREFIX + meta.id, input.code)
  const list = await readMeta()
  await writeMeta([...list, meta])
  return meta
}

export async function updatePlugin(id: string, patch: Partial<PluginMeta>): Promise<void> {
  const list = await readMeta()
  await writeMeta(list.map(p => (p.id === id ? { ...p, ...patch, id: p.id } : p)))
}

export async function removePlugin(id: string): Promise<void> {
  const list = await readMeta()
  await writeMeta(list.filter(p => p.id !== id))
  try {
    await store.del(CODE_PREFIX + id)
  } catch {
    /* 索引里已经没了，源码残留不影响任何逻辑 */
  }
}

/** 导出成一个可再导入的 JSON（换机、备份、发给别人） */
export async function exportPlugin(id: string): Promise<string> {
  const meta = (await readMeta()).find(p => p.id === id)
  const code = await readPluginCode(id)
  return JSON.stringify(
    {
      dengxuPlugin: 1,
      name: meta?.name ?? 'plugin',
      version: meta?.version ?? '',
      kind: meta?.kind ?? 'js',
      code,
    },
    null,
    2,
  )
}

/**
 * 清掉所有插件的**执行记录**（`lastError` / `lastRunAt`）。
 * 面板上"全部重来一遍"用得到：改了设置想重跑，就得先装作没跑过。
 */
export async function clearRunState(): Promise<void> {
  const list = await readMeta()
  await writeMeta(list.map(({ lastError: _e, lastRunAt: _r, lastRunMs: _m, ...rest }) => rest))
}

/** 仅供测试：把内存缓存打回未加载状态 */
export function __resetPluginCache(): void {
  cache = null
}
