import type { GameTime } from '@/stores/game'
import type { WorldCard } from '@/types/cards'

/*
  ── 世界时间：从「元年一月一日」到「1942 年冬」（2026-12）────────

  玩家原话：「现在本项目的各个世界书没有起始时间，进游戏统一一年一月一日，
  给世界书添加可自定义起始时期（用于那种有历史事件的同人世界书确定时间轴）」。

  在这之前，所有世界的第一幕都发生在 `1-01-01 09:00`。对架空世界无所谓，
  对"1942 年冬的伦敦"这种卡是致命的：模型读到"1 年 1 月 1 日"，
  会把它当成某个虚构纪元，时代感整个跑偏。

  ## 两种模式，因为它们解决的是不同的问题

  `exact` —— 作者知道确切坐标（1942-11-03）。给数字，模型据此判断
    季节、历史事件是否已经发生、离某个日子还有多久。

  `vague` —— 作者只知道"那个年代"，不想编日期（「1950 年代的某个冬天」）。
    **一个数字都不给**。给了就等于逼模型去算一个它算不对的日历，
    然后它会煞有介事地写"三天后，1953 年 1 月 7 日"。

  `default` —— 不填，维持老行为。
*/

export const DEFAULT_START_TIME: GameTime = {
  year: 1, month: 1, day: 1, hour: 9, minute: 0,
}

function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : NaN
  if (Number.isNaN(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * 从世界卡算出这一局的起始时间。
 *
 * 越界值会被夹到合法范围（而不是报错）：`month: 13` 是明显的填写失误，
 * 让整张卡打不开比悄悄改成 12 更糟。
 */
export function resolveStartTime(world: WorldCard | null | undefined): GameTime {
  const st = world?.story?.startTime
  if (!st || st.mode === 'default') return { ...DEFAULT_START_TIME }

  if (st.mode === 'vague') {
    const label = String(st.label || '').trim()
    if (!label) return { ...DEFAULT_START_TIME }
    /*
      数字保留默认值但**不是给玩家看的** —— 界面和提示词都会优先用 label。
      留着它们是为了让 `GameTime` 的结构永远是完整的，各处取值不用判空。
    */
    return { ...DEFAULT_START_TIME, label }
  }

  // exact
  return {
    year: clampInt(st.year, 1, 1, 99999),
    month: clampInt(st.month, 1, 1, 12),
    day: clampInt(st.day, 1, 1, 31),
    hour: clampInt(st.hour, 9, 0, 23),
    minute: clampInt(st.minute, 0, 0, 59),
  }
}

/** 给玩家看的那个字符串。有 label 就只显示 label。 */
export function formatGameTime(t: GameTime | null | undefined): string {
  const label = (t?.label || '').trim()
  if (label) return label
  if (!t) return '—'
  const pad = (n: number) => String(n ?? 0).padStart(2, '0')
  return `${t.year ?? 1}-${pad(t.month ?? 1)}-${pad(t.day ?? 1)} ${pad(t.hour ?? 0)}:${pad(t.minute ?? 0)}`
}

/**
 * 交给模型的那一份。
 *
 * 模糊时间只给一句话、**不给任何数字** —— 模型看到 `year: 1950` 就会
 * 开始算"那是 73 年前"，而它需要的只是"这个故事发生在那个年代"。
 */
export function gameTimeForModel(t: GameTime | null | undefined): unknown {
  const label = (t?.label || '').trim()
  if (label) {
    return {
      时间: label,
      说明: '这个世界没有精确日历。按季节、天光、街上的事来写时间流逝，不要报出具体的年、月、日。',
    }
  }
  if (!t) return undefined
  return { year: t.year, month: t.month, day: t.day, hour: t.hour, minute: t.minute }
}

/** 世界卡上的起始时间是不是"有作者特意设置的"（编辑器据此决定默认收起还是展开） */
export function hasCustomStartTime(world: WorldCard | null | undefined): boolean {
  const st = world?.story?.startTime
  if (!st) return false
  if (st.mode === 'exact') return true
  if (st.mode === 'vague') return !!String(st.label || '').trim()
  return false
}
