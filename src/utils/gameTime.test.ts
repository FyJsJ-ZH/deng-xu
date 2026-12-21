import { describe, it, expect } from 'vitest'
import { resolveStartTime, formatGameTime, gameTimeForModel } from './gameTime'
import type { WorldCard } from '@/types/cards'

/*
  ── 起始时间（2026-12）───────────────────────────────────────

  玩家原话：「世界书设计了起始时间节点，局内无变化」。

  查出两处：
    1. `SessionSetup.handleLaunch` 里还留着 `setTime({year:1,...})` —— 把
       `initFromWorld` 刚设好的世界卡起始时间**原样盖回 1-01-01 09:00**。
    2. `resolveStartTime` 本身没测过：exact / vague / default 三条路只有代码没有断言。

  这里锁第 2 件（第 1 件在 SessionSetup 里删掉了，靠代码走查）。
*/

const world = (startTime?: WorldCard['story']['startTime']): WorldCard => ({
  id: 'w', title: '测试', tagline: '', worldLore: '', rules: '',
  attributes: [], resources: [], backgrounds: [], attributePoints: 0,
  items: [], lores: [], characters: [],
  story: {
    atmosphere: '', mainQuest: '', enableStages: false, stages: [],
    enableChoices: true, urgencyAfterTurns: 0, openerSlot: '', openingSeeds: {},
    ...(startTime ? { startTime } : {}),
  },
  narrative: { pov: 'third', tense: 'present', replyLength: 1800, customStyle: '' },
  enableMechanics: false, avatarStyle: 'ink', avatarTone: '#000',
  createdAt: 0, updatedAt: 0, builtin: true,
} as WorldCard)

describe('resolveStartTime', () => {
  it('不填 → 1-01-01 09:00（老行为）', () => {
    expect(resolveStartTime(world())).toEqual({ year: 1, month: 1, day: 1, hour: 9, minute: 0 })
  })

  it('exact：用作者给的年月日时', () => {
    const t = resolveStartTime(world({ mode: 'exact', year: 1942, month: 11, day: 3, hour: 6, minute: 30 }))
    expect(t).toEqual({ year: 1942, month: 11, day: 3, hour: 6, minute: 30 })
    expect(t.label).toBeUndefined()
  })

  it('exact 缺的字段补默认、越界的夹到合法范围', () => {
    const t = resolveStartTime(world({ mode: 'exact', year: 1942, month: 13, day: 40, hour: 25, minute: 90 }))
    expect(t.year).toBe(1942)
    expect(t.month).toBe(12)
    expect(t.day).toBe(31)
    expect(t.hour).toBe(23)
    expect(t.minute).toBe(59)
  })

  it('vague：只带 label，数字留在默认值上', () => {
    const t = resolveStartTime(world({ mode: 'vague', label: '1950 年代的某个冬天' }))
    expect(t.label).toBe('1950 年代的某个冬天')
    expect(t.year).toBe(1)   // 数字不是给玩家看的
  })

  it('vague 但 label 是空的 → 退回默认，不产生一个没有时间的世界', () => {
    const t = resolveStartTime(world({ mode: 'vague', label: '   ' }))
    expect(t.label).toBeUndefined()
    expect(t.year).toBe(1)
  })
})

describe('formatGameTime', () => {
  it('有 label 就只显示 label', () => {
    expect(formatGameTime({ year: 1, month: 1, day: 1, hour: 9, minute: 0, label: '雾起时' })).toBe('雾起时')
  })

  it('没有 label 时拼 YYYY-MM-DD HH:MM', () => {
    expect(formatGameTime({ year: 1942, month: 11, day: 3, hour: 6, minute: 5 })).toBe('1942-11-03 06:05')
  })
})

describe('gameTimeForModel', () => {
  it('有 label 时**只给一句话**，不撒任何数字', () => {
    const v = gameTimeForModel({ year: 1950, month: 1, day: 1, hour: 9, minute: 0, label: '1950 年代的某个冬天' }) as any
    expect(v.时间).toBe('1950 年代的某个冬天')
    expect(v.year).toBeUndefined()
    expect(v.month).toBeUndefined()
    expect(String(v.说明)).toContain('不要报出具体的年')
  })

  it('没有 label 时给完整的年月日时分', () => {
    const v = gameTimeForModel({ year: 1942, month: 11, day: 3, hour: 6, minute: 5 }) as any
    expect(v).toEqual({ year: 1942, month: 11, day: 3, hour: 6, minute: 5 })
  })
})
