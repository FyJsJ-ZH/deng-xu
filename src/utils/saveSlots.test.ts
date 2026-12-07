import { describe, it, expect, beforeEach, vi } from 'vitest'

/*
  ── 槽的测试为什么要自己造一个 localStorage ────────────────────

  vitest 跑在 node 环境（`vitest.config.ts` 里 environment: 'node'），
  没有 localStorage，也没有 indexedDB。

  但这两样恰好都能"降级"：
    · `createKVStore` 在没有 indexedDB 时退到内存 Map（见 utils/idb.ts）
    · localStorage 只有七八个方法，自己写一个 20 行的替身就够

  所以这里测的是**真实代码路径**，不是被 mock 掉的空壳。
  只有时间相关的（`relativeTime`）才用假时钟。
*/

const mem = new Map<string, string>()
const ls = {
  getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
  setItem: (k: string, v: string) => { mem.set(k, String(v)) },
  removeItem: (k: string) => { mem.delete(k) },
  clear: () => { mem.clear() },
  key: (i: number) => [...mem.keys()][i] ?? null,
  get length() { return mem.size },
}

vi.stubGlobal('localStorage', ls)
vi.stubGlobal('sessionStorage', {
  ...ls,
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
})

const {
  defaultSlotName, deleteSlot, duplicateSlot, ensureFirstSlot, getActiveSlotId,
  getSlotList, humanBytes, loadSlotList, readSlot, renameSlot,
  saveCurrentToSlot, setActiveSlotId, switchToSlot,
  __clearAllSlots, __putSlotRaw,
} = await import('./saveSlots')

/** 造一份"玩到第 N 轮"的 game store 持久化结构 */
function seedProgress(turns: number, worldTitle = '雾都 1905', playerName = '沈砚') {
  const history = Array.from({ length: turns * 2 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `第 ${Math.floor(i / 2) + 1} 轮的内容`,
  }))
  mem.set('pale-notes-storage', JSON.stringify({
    state: { history, playerName, turnSnapshots: [], memory: null },
    version: 3,
  }))
  mem.set('pale-notes-session', JSON.stringify({
    state: { world: { title: worldTitle }, player: { name: playerName } },
    version: 1,
  }))
}

beforeEach(async () => {
  mem.clear()
  await __clearAllSlots()
})

describe('槽的命名', () => {
  it('世界名 + 轮数，比「存档 2」有用', () => {
    expect(defaultSlotName({ worldTitle: '雾都 1905', turns: 3 })).toBe('雾都 1905 · 第 3 轮')
  })

  it('没世界名就用主角名兜底', () => {
    expect(defaultSlotName({ playerName: '沈砚', turns: 1 })).toBe('沈砚 · 第 1 轮')
  })

  it('什么都没开局时给「未命名存档」，不是空字符串', () => {
    expect(defaultSlotName({ turns: 0 })).toBe('未命名存档')
  })
})

describe('保存与列出', () => {
  it('默认名叫「世界名 · 第 N 轮」，轮数按 assistant 条数算', async () => {
    seedProgress(4)
    const sum = await saveCurrentToSlot(null)
    expect(sum.name).toBe('雾都 1905 · 第 4 轮')
    expect(sum.turns).toBe(4)
    expect(sum.worldTitle).toBe('雾都 1905')
    expect(sum.bytes).toBeGreaterThan(0)
    expect(getSlotList()).toHaveLength(1)
  })

  it('同一个 id 再存一次是更新，不是多一个槽', async () => {
    seedProgress(2)
    const first = await saveCurrentToSlot(null)
    seedProgress(5)
    const again = await saveCurrentToSlot(first.id)
    expect(again.id).toBe(first.id)
    expect(again.turns).toBe(5)
    expect(again.createdAt).toBe(first.createdAt) // 创建时间要留住
    expect(getSlotList()).toHaveLength(1)
  })

  it('存档内容能原样读回来（含归档字段位置）', async () => {
    seedProgress(3)
    const sum = await saveCurrentToSlot(null)
    const save = await readSlot(sum.id)
    expect(save).not.toBeNull()
    expect(save!.format).toBe('deng-xu-save')
    const st = (save!.data['pale-notes-storage'] as any).state
    expect(st.history).toHaveLength(6)
  })
})

describe('改名 / 复制 / 删除', () => {
  it('改名会截断到 40 字，且不接受空名', async () => {
    seedProgress(1)
    const sum = await saveCurrentToSlot(null)
    await renameSlot(sum.id, '  第二走法  ')
    expect(getSlotList()[0]!.name).toBe('第二走法')

    await renameSlot(sum.id, '   ')
    expect(getSlotList()[0]!.name).toBe('第二走法')

    await renameSlot(sum.id, 'x'.repeat(80))
    expect(getSlotList()[0]!.name).toHaveLength(40)
  })

  it('复制出来的是独立副本，名字带「副本」', async () => {
    seedProgress(2)
    const a = await saveCurrentToSlot(null, '原档')
    const b = await duplicateSlot(a.id)
    expect(b!.name).toBe('原档 副本')
    expect(getSlotList()).toHaveLength(2)
    expect(await readSlot(b!.id)).not.toBeNull()
  })

  it('删掉当前槽之后，active 归零 —— 不会指向一个不存在的槽', async () => {
    seedProgress(1)
    const sum = await saveCurrentToSlot(null)
    setActiveSlotId(sum.id)
    expect(getActiveSlotId()).toBe(sum.id)
    await deleteSlot(sum.id)
    expect(getActiveSlotId()).toBe(null)
    expect(getSlotList()).toHaveLength(0)
  })
})

describe('切换', () => {
  it('切走之前会把当前进度写回原槽，所以「换一局」不等于「覆盖」', async () => {
    seedProgress(2)
    const a = await saveCurrentToSlot(null, 'A')
    setActiveSlotId(a.id)

    // 在 A 上又玩了三轮，然后新建 B
    seedProgress(5)
    const b = await saveCurrentToSlot(null, 'B')
    // 手工把 active 切到 A，模拟"当前在 B 的进度上，要切回 A"
    setActiveSlotId(b.id)

    const r = await switchToSlot(a.id)
    expect(r.ok).toBe(true)
    expect(getActiveSlotId()).toBe(a.id)

    // B 被写回了 5 轮（切走那一刻的进度）
    const list = await loadSlotList()
    expect(list.find(s => s.id === b.id)!.turns).toBe(5)
    // localStorage 里此刻是 A 的内容（2 轮 = 4 条）
    const st = JSON.parse(localStorage.getItem('pale-notes-storage')!).state
    expect(st.history).toHaveLength(4)
  })

  it('目标槽不存在时明确失败，不动当前进度', async () => {
    seedProgress(2)
    const a = await saveCurrentToSlot(null, 'A')
    setActiveSlotId(a.id)
    const r = await switchToSlot('不存在的 id')
    expect(r.ok).toBe(false)
    expect(r.error).toContain('不存在')
    expect(getActiveSlotId()).toBe(a.id)
  })

  it('来自更新版本的存档拒绝切换（防止切出一个半坏的局）', async () => {
    seedProgress(1)
    const a = await saveCurrentToSlot(null, 'A')
    const original = await readSlot(a.id)
    // 直接把版本号抬到未来
    await __putSlotRaw(a.id, { ...original!, version: 999 })
    const r = await switchToSlot(a.id)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('更新')
  })
})

describe('老玩家迁移', () => {
  it('没有任何槽但有进度时，自动收成第一个槽并设为当前', async () => {
    seedProgress(7)
    const created = await ensureFirstSlot()
    expect(created).not.toBeNull()
    expect(created!.turns).toBe(7)
    expect(getActiveSlotId()).toBe(created!.id)
    expect(getSlotList()).toHaveLength(1)
  })

  it('没有进度就不造空槽 —— 空槽会让「继续」看起来可用', async () => {
    mem.set('pale-notes-storage', JSON.stringify({ state: { history: [] }, version: 3 }))
    expect(await ensureFirstSlot()).toBeNull()
    expect(getSlotList()).toHaveLength(0)
  })

  it('已经有槽时不再自动新建（重复调用是安全的）', async () => {
    seedProgress(2)
    await ensureFirstSlot()
    const again = await ensureFirstSlot()
    expect(again).toBeNull()
    expect(getSlotList()).toHaveLength(1)
  })
})

describe('槽里装什么，不装什么', () => {
  /*
    ⚠️ 这一条防的是"存档把配置吃掉"（2026-12）。

    模型设置、教程状态属于这台设备。如果槽把它们一起收进去，
    切回一个旧槽就会把当前用的 key 换成那个槽里记的 ——
    而且界面上不会说一句话，只表现为"突然连不上了"。
    这类 bug 极难归因，所以锁死在这里。
  */
  it('不包含设备级配置（模型设置 / 教程状态）', async () => {
    seedProgress(2)
    mem.set('pale-notes-ui', JSON.stringify({ state: { llm: { apiKey: 'sk-should-not-be-saved' } }, version: 1 }))
    mem.set('pale-notes-meta', JSON.stringify({ state: { hasSeenTutorial: true }, version: 1 }))

    const sum = await saveCurrentToSlot(null)
    const save = await readSlot(sum.id)
    expect(save).not.toBeNull()
    expect(save!.data['pale-notes-ui']).toBeUndefined()
    expect(save!.data['pale-notes-meta']).toBeUndefined()
    // 但"这一局"的两样必须在
    expect(save!.data['pale-notes-storage']).toBeDefined()
    expect(save!.data['pale-notes-session']).toBeDefined()
  })

  it('切换槽不会动当前的模型设置', async () => {
    seedProgress(1)
    const a = await saveCurrentToSlot(null, 'A')
    // 存档之后玩家换了 key
    mem.set('pale-notes-ui', JSON.stringify({ state: { llm: { apiKey: 'sk-new' } }, version: 1 }))

    await switchToSlot(a.id)
    const ui = JSON.parse(localStorage.getItem('pale-notes-ui')!)
    expect(ui.state.llm.apiKey).toBe('sk-new')
  })
})

describe('体积显示', () => {
  it('KB / MB 两个档位', () => {
    expect(humanBytes(900)).toBe('1 KB')
    expect(humanBytes(2048)).toBe('2 KB')
    expect(humanBytes(3 * 1024 * 1024)).toBe('3.0 MB')
  })
})
