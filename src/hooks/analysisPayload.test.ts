import { describe, it, expect } from 'vitest'
import { buildAnalysisPayload } from './useGameEngine'
import type { GameState } from '@/stores/game'

/*
  ── 为什么这个纯函数值得单测 ────────────────────────────────────

  它现在被两条路用：正常回合、和「只重试结算」。

  两处各写一遍的旧版有个隐蔽的失败模式：以后给 `currentState` 加一个字段，
  改了一处忘了另一处 —— 重试出来的结算和正常那一轮用的是**不同的输入**，
  于是同一段正文算出不同的数值，而界面上什么都不会说。

  所以这里锁的是"输入里有该有的东西"，不是"JSON 格式对不对"。
*/

function fakeState(over: Partial<GameState> = {}): GameState {
  return {
    attributeDefs: [{ id: 'lantern', name: '灯', color: '#000', description: '' } as any],
    resourceDefs: [{ id: 'funds', name: '资金', max: 20 } as any],
    aspects: { lantern: 3 },
    resources: { funds: 7 },
    inventory: [{ id: 'i1', name: '银币' } as any],
    lores: [],
    rites: [],
    languages: [],
    characters: [
      {
        id: 'c1',
        name: '阿斯莫德',
        description: '长着一张让人不安的漂亮脸',
        // 这两样又大又没用 —— 分析时应该被 slim 掉
        avatar: 'data:image/png;base64,' + 'A'.repeat(500),
        look: { skin: 'pale' },
      } as any,
    ],
    locations: [],
    unlockedDoors: [],
    stage: '',
    location: 'college_hall',
    sceneId: 'library',
    time: { year: 1, month: 1, day: 2, hour: 8, minute: 28 } as any,
    identity: '',
    history: [],
    summary: '',
    memory: { bonds: [], threads: [], timeline: [], earlierSummary: '', updatedAtTurn: 0 } as any,
    tags: [],
    story: { activeEventId: '' } as any,
    currentOptions: [],
    isGameStarted: true,
    knownFacts: [],
    facts: [],
    playerName: '沈砚',
    sessionUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, estimated: false },
    ...over,
  } as unknown as GameState
}

const base = {
  actionText: '我走下课后',
  actionType: 'custom',
  narrative: '教室里的灯闪了两下。',
  storyContext: undefined as string | undefined,
  turnNumber: 4,
}

describe('结算输入', () => {
  it('带上了这一轮的动作、正文、轮次', () => {
    const json = JSON.parse(buildAnalysisPayload({ ...base, state: fakeState() }))
    expect(json.userAction).toBe('我走下课后')
    expect(json.userActionType).toBe('custom')
    expect(json.narrativeOutput).toBe('教室里的灯闪了两下。')
    expect(json.currentState.turn).toBe(4)
  })

  it('属性与资源按"id → 值"展开，资源还要带上名称和上限', () => {
    const json = JSON.parse(buildAnalysisPayload({ ...base, state: fakeState() }))
    expect(json.currentState.attributes).toEqual({ lantern: 3 })
    expect(json.currentState.resources.funds).toEqual({ 名称: '资金', 当前: 7, 上限: 20 })
  })

  it('storyContext 原样带上（事件触发时数据 AI 要靠它）', () => {
    const json = JSON.parse(buildAnalysisPayload({
      ...base,
      storyContext: '[系统事件触发: 走廊的低语]\n有人在念你的名字。',
      state: fakeState(),
    }))
    expect(json.currentState).toBeTruthy()
    expect(json.storyContext).toContain('走廊的低语')
  })

  it('人物卡被瘦身：头像和立绘规格不进结算', () => {
    const json = JSON.parse(buildAnalysisPayload({ ...base, state: fakeState() }))
    const c = json.currentState.characters[0]
    expect(c.name).toBe('阿斯莫德')
    expect(c.avatar).toBeUndefined()
    expect(c.look).toBeUndefined()
    // 描述要留，但要截断 —— 不然一张卡就是几万字符
    expect(typeof c.description).toBe('string')
  })

  it('本轮已记录的记忆一起带上，避免它把同一件事记第二遍', () => {
    const state = fakeState({
      memory: {
        bonds: [{ who: '阿斯莫德', note: '欠他一本书' }],
        threads: [{ text: '还没还书' }],
        timeline: [{ turn: 3, beat: '借书' }],
        earlierSummary: '',
        updatedAtTurn: 3,
      } as any,
    })
    const json = JSON.parse(buildAnalysisPayload({ ...base, state }))
    expect(json.currentState.memory.bonds).toHaveLength(1)
    expect(json.currentState.memory.timeline[0].turn).toBe(3)
  })

  it('两份输入在同样数据下逐字节相同 —— 重试与正常走的是同一条路', () => {
    const a = buildAnalysisPayload({ ...base, state: fakeState() })
    const b = buildAnalysisPayload({ ...base, state: fakeState() })
    expect(a).toBe(b)
  })
})
