import { describe, it, expect } from 'vitest'
import { parseCardFile } from './cardImport'

/*
  ── 这一组盯的是一件事：**同一份文件，哪个入口都能进** ─────────────

  玩家报的 bug 原文是「世界书导入有 bug」，截图里是
  「导入失败：没有识别到世界卡」。而 `WorldPackManager` 明明认得世界书 ——
  他点的是卡片墙顶部那个 ↑，走的是另一套只认世界卡的导入。

  所以这里不测"解析对不对"（那几十条在 stLorebook / worldPack 各自的
  测试里），只测"这几类文件都归到正确的 kind"。谁哪天再往某个入口
  塞一套私有逻辑，这些用例不会红 —— 但 `StartScreen` 不再有自己的
  解析代码这件事，靠代码评审保证。

  真实文件用最小可用的形状构造，不依赖仓库里的样例。
*/

/** 造一个 File。node 环境下 Blob/File 是全局的（Node 20+） */
function fileOf(name: string, content: unknown): File {
  const text = typeof content === 'string' ? content : JSON.stringify(content)
  return new File([text], name, { type: 'application/json' })
}

function fileOfBytes(name: string, bytes: Uint8Array): File {
  // 显式拷贝到一个真 ArrayBuffer：TS 里 Uint8Array<ArrayBufferLike> 不算 BlobPart
  const ab = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(ab).set(bytes)
  return new File([ab], name)
}

describe('SillyTavern 世界书（玩家报错的那种）', () => {
  it('{ entries: { "0": {...} } } 能被认成世界书，不再是"没有识别到世界卡"', async () => {
    const book = {
      entries: {
        0: {
          key: ['雾都', '伦敦'],
          content: '煤气灯下压着湿冷的雾，泰晤士河的水汽混着煤烟。',
          comment: '雾都',
          disable: false,
        },
        1: {
          key: ['阿斯莫德'],
          content: '阿斯莫德·安塔列斯，长着一张让人不安的漂亮脸。',
          comment: '人物',
          disable: false,
        },
      },
    }
    const r = await parseCardFile(fileOf('世界书.json', book))
    expect(r.kind).toBe('worlds')
    if (r.kind === 'worlds') {
      expect(r.worlds).toHaveLength(1)
      expect(r.worlds[0]!.lores.length).toBeGreaterThan(0)
      // 文案要说人话，而不是"没有识别到世界卡"
      expect(r.message).toContain('世界书')
      // ST 的触发词在本作不生效 —— 这一句必须跟着，否则玩家会以为关键词能触发
      expect(String(r.note || '')).toContain('关键词')
    }
  })

  it('entries 是数组形状也认（ST 两代导出格式）', async () => {
    const book = {
      entries: [
        { key: ['a'], content: '第一条设定正文。', comment: 'A' },
        { key: ['b'], content: '第二条设定正文。', comment: 'B' },
      ],
    }
    const r = await parseCardFile(fileOf('x.json', book))
    expect(r.kind).toBe('worlds')
  })

  it('条目全空时给一句解释，而不是静默失败', async () => {
    const r = await parseCardFile(fileOf('empty.json', { entries: {} }))
    expect(r.kind).toBe('error')
    if (r.kind === 'error') expect(r.message.length).toBeGreaterThan(8)
  })
})

describe('本作自己的格式', () => {
  it('世界卡（单张）', async () => {
    const r = await parseCardFile(fileOf('w.world.json', { title: '测试世界', worldLore: '正文' }))
    expect(r.kind).toBe('worlds')
    if (r.kind === 'worlds') {
      expect(r.worlds).toHaveLength(1)
      expect(r.message).toContain('1 张世界卡')
    }
  })

  it('世界卡数组', async () => {
    const r = await parseCardFile(fileOf('all.json', [{ title: 'A' }, { title: 'B' }, { nope: 1 }]))
    expect(r.kind).toBe('worlds')
    if (r.kind === 'worlds') expect(r.worlds).toHaveLength(2)
  })

  it('老版卡包 bundle（format: pale-notes-bundle）', async () => {
    const r = await parseCardFile(fileOf('bundle.json', {
      format: 'pale-notes-bundle',
      version: 1,
      world: { title: '单个的' },
      worlds: [{ title: '多个的' }],
    }))
    expect(r.kind).toBe('worlds')
    if (r.kind === 'worlds') expect(r.worlds.map(w => w.title).sort()).toEqual(['单个的', '多个的'])
  })
})

describe('认不出来的东西', () => {
  it('普通文本给一句"能导入什么"，而不是裸报错', async () => {
    const f = new File(['这只是一段散文'], 'notes.txt', { type: 'text/plain' })
    const r = await parseCardFile(f)
    expect(r.kind).toBe('error')
    if (r.kind === 'error') {
      // 要列出能导什么，玩家才知道下一步
      expect(r.message).toContain('能导进来的是')
      expect(r.message).toContain('世界卡')
      expect(r.message).toContain('SillyTavern')
    }
  })

  it('不是 PNG 卡也不是 JSON —— 说清 WebP/JPEG 存不了卡', async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])
    const r = await parseCardFile(fileOfBytes('photo.jpg', bytes))
    expect(r.kind).toBe('error')
    if (r.kind === 'error') expect(r.message).toContain('WebP')
  })
})
