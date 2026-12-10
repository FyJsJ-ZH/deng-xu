import { describe, it, expect, beforeEach } from 'vitest'
import { useGameStore, type TurnSnapshot } from './game'

/*
  ── 最小复现：回溯恢复了数值，历史却没动 ──────────────────────

  浏览器走查里看到的：`rewindTo(1)` 返回 true，`resources.funds` 从 20 变成 10
  （说明 `snapshotToState` 生效了），`turnSnapshots` 也被切成 [0,1]，
  **但 `history` 还是 8 条**。

  单测里现有的用例都是"快照链首尾相接、delta 加起来正好等于 historyLength"，
  而真实数据里不是这样：StrictMode 会把同一个 turn 拍两次快照，
  第二次的 delta 覆盖第一次，于是 `historyLength` 与 `delta` 的关系
  变成"baseline 补三条、delta 只补一条"。
*/

const msg = (role: 'assistant' | 'system' | 'user', text: string) => ({
  role, content: text,
})

function snap(o: {
  turn: number
  historyLength: number
  delta: number
  funds: number
}): TurnSnapshot {
  return {
    turn: o.turn,
    historyLength: o.historyLength,
    historyDelta: Array.from({ length: o.delta }, (_, i) => msg('assistant', `t${o.turn}#${i}`)),
    playerAction: '',
    summary: '',
    memory: { bonds: [], threads: [], timeline: [], earlierSummary: '', updatedAtTurn: 0 } as any,
    resources: { funds: o.funds },
    aspects: {},
    inventory: [],
    characters: [],
    lores: [],
    rites: [],
    languages: [],
    locations: [],
    unlockedDoors: [],
    knownFacts: [],
    facts: [],
    readBooks: [],
    masteredLores: [],
    tags: [],
    story: {} as any,
    time: { year: 1, month: 1, day: 1, hour: 9, minute: 0 },
    identity: '',
    location: '',
    sceneId: undefined,
    stage: 'init',
    currentOptions: [],
    turnsSinceLastMajorEvent: 0,
  } as unknown as TurnSnapshot
}

beforeEach(() => {
  useGameStore.getState().resetGame({ keepStarted: true })
})

describe('回溯 · 快照链里有跳号 / delta 残缺', () => {
  /*
    ⚠️ 这一条盯的是**不撕裂**，不是"必须成功"。

    玩家报「返回前面几轮时已有的结算消失」，查出来的形状是：
    数值回滚了，历史没回滚 —— 界面还显示着后面几轮的正文，
    而状态是第 N 轮的。

    来源是 `locateByContent`：delta 残缺时拿一条短 delta 去匹配，
    命中靠后的位置，`slice(0, i + delta.length)` 切出一段**比目标轮更长**的历史。

    现在的契约是：要么两者一起回滚，要么一样都不动。
    "回不去"是一次明确的失败，"回去一半"是一个会一直留着的不一致。
  */
  it('★ delta 残缺时宁可失败，也不能只回滚数值不回滚历史', () => {
    const history = [
      msg('assistant', 'a1'), msg('assistant', 'a2'), msg('system', 's1'), msg('system', 's2'),
      msg('assistant', 'a3'), msg('system', 's3'),
      msg('assistant', 'a4'), msg('system', 's4'),
    ]
    // turn1 声称 len=4，实际只留下 1 条 delta —— 真实数据里被重复拍快照就是这个形状
    const snaps = [
      snap({ turn: 0, historyLength: 0, delta: 0, funds: 0 }),
      snap({ turn: 1, historyLength: 4, delta: 1, funds: 10 }),
      snap({ turn: 3, historyLength: 6, delta: 2, funds: 15 }),
      snap({ turn: 4, historyLength: 8, delta: 2, funds: 20 }),
    ]
    useGameStore.setState({
      history: history as any,
      turnSnapshots: snaps,
      resources: { funds: 20 },
    })

    const ok = useGameStore.getState().rewindTo(1)
    const after = useGameStore.getState()

    if (ok) {
      // 成功就必须两边一致
      expect(after.resources.funds).toBe(10)
      expect(after.history.length).toBe(4)
    } else {
      // 失败就必须什么都没动
      expect(after.resources.funds).toBe(20)
      expect(after.history.length).toBe(8)
      expect(after.turnSnapshots.length).toBe(4)
    }
  })

  it('★ delta 完整时正常回滚，且两边一致', () => {
    const history = [
      msg('assistant', 'a1'), msg('system', 's1'),
      msg('assistant', 'a2'), msg('system', 's2'),
      msg('assistant', 'a3'), msg('system', 's3'),
    ]
    // 每轮 delta 都是完整的两条（assistant + 那条状态变更）
    useGameStore.setState({
      history: history as any,
      turnSnapshots: [
        snap({ turn: 0, historyLength: 0, delta: 0, funds: 0 }),
        {
          ...snap({ turn: 1, historyLength: 2, delta: 0, funds: 5 }),
          historyDelta: [msg('assistant', 'a1'), msg('system', 's1')],
        },
        {
          ...snap({ turn: 2, historyLength: 4, delta: 0, funds: 10 }),
          historyDelta: [msg('assistant', 'a2'), msg('system', 's2')],
        },
        {
          ...snap({ turn: 3, historyLength: 6, delta: 0, funds: 15 }),
          historyDelta: [msg('assistant', 'a3'), msg('system', 's3')],
        },
      ],
      resources: { funds: 15 },
    })

    const ok = useGameStore.getState().rewindTo(2)
    const after = useGameStore.getState()
    expect(ok).toBe(true)
    expect(after.resources.funds).toBe(10)
    expect(after.history.length).toBe(4)
    expect(after.history.map(m => m.content)).toEqual(['a1', 's1', 'a2', 's2'])
  })
})
