import { readStCardFromPng } from './pngCard'
import { stCardToWorld } from './stCardToWorld'
import { fromSillyTavernLorebook, isSillyTavernLorebook } from './stLorebook'
import { isSillyTavernPreset, stPresetToNarrativePreset } from './stPreset'
import { parseWorldbook, worldbookToPack } from './worldbook'
import { validatePack } from './worldPack'
import type { NarrativePreset, WorldCard } from '@/types/cards'

/*
  ── 一个文件，五种东西（2026-12）────────────────────────────────

  玩家截图里的报错是「导入失败：没有识别到世界卡（请选择导出的 .world.json
  或卡包文件）」，而他手里拿的是一本 SillyTavern 世界书。

  bug 不在解析：`WorldPackManager` 那套早就认得世界书、ST 预设、PNG 卡。
  问题在**入口**——卡片墙顶部那个 ↑ 按钮走的是另一套导入代码
  （`StartScreen.handleImport`），它只认本作自己的世界卡。

  于是同一份文件，从页面底部「导入世界包」能进，从顶部「导入」进不去。
  两个按钮长得一样、位置隔了两屏，玩家不可能知道该按哪个。

  这个文件把那套识别逻辑抽出来，两个入口共用。**顺序是被验证过的**，
  见下面每一段的注释 —— 别重排。

  留在组件里的只有"写进哪个 store"：世界走 `importWorlds`，
  预设走 `saveNarrativePreset`。解析层不认识 store，也就不怕循环依赖。
*/

/** 解析结果。`kind` 决定调用方往哪个 store 写 */
export type ParsedCard =
  | {
    kind: 'worlds'
    worlds: WorldCard[]
    /** 给玩家看的一句话（已写好的中文，调用方直接 flash 出去） */
    message: string
    /** 额外提示，例如"ST 的触发词在本作不生效" */
    note?: string
  }
  | { kind: 'preset'; preset: NarrativePreset; message: string }
  | { kind: 'error'; message: string }

/** 认不出来时统一附上这一句 —— 光说"不认识"玩家没法往下走 */
const ACCEPTS_HINT = '能导进来的是：世界卡（.world.json）、世界包、本作世界书、'
  + 'SillyTavern 世界书 / 提示词预设 / 角色卡（含 PNG 卡）。'

function packMessage(worlds: WorldCard[], note?: string): string {
  const chars = worlds.reduce((n, w) => n + ((w.characters || []).length), 0)
  return `导入完成：新增 ${worlds.length} 个世界（含 ${chars} 张角色卡）。`
    + '若与原卡片 id 相同，已自动分配新 id 而不会覆盖你的卡。'
    + (note ? '　' + note : '')
}

/**
 * 认出这个文件是什么，并转成能直接落库的东西。
 *
 * 不抛异常：认不出来返回 `kind: 'error'` 带一句人话 —— 调用方在
 * 多选导入里要能一个失败不影响其余。
 */
export async function parseCardFile(file: File): Promise<ParsedCard> {
  /*
    ⚠️ 先按**字节**读，不按 `text()` 读。

    ST 的"重设定卡"是 **PNG**：JSON 被 base64 塞在图片的 tEXt chunk 里，
    `file.text()` 得到的是解码失败的二进制，`JSON.parse` 直接抛。
    这类卡等于整批进不来，而报错只有一句"文件不是合法 JSON"。
  */
  const buf = await file.arrayBuffer()

  let raw: unknown = null
  try {
    raw = JSON.parse(new TextDecoder().decode(buf))
  } catch {
    const card = readStCardFromPng(buf)
    if (!card) {
      return {
        kind: 'error',
        message: '这个文件不是 JSON，里面也没有 SillyTavern 的角色卡数据。'
          + '（WebP / JPEG 存不了卡数据 —— 那只是一张图，不是卡。）'
          + ACCEPTS_HINT,
      }
    }
    /*
      PNG 卡走"完整世界卡"这条路：原作者把属性、资源、人物档案全写在
      `[initvar]` 里了，`stCardToWorld` 读那张表翻成灯叙的字段。
      只取 `character_book` 会得到一个"能读设定但玩不起来"的世界。
    */
    const converted = stCardToWorld(card)
    if (!converted) {
      return {
        kind: 'error',
        message: '这张 SillyTavern 角色卡里的世界书是空的（条目都被停用或没有正文）。',
      }
    }
    const s = converted.stats
    return {
      kind: 'worlds',
      worlds: [converted.world],
      message: `已转换：《${converted.world.title}》—— `
        + `${s.characters} 个角色、${s.attributes} 项属性、${s.resources} 条资源、`
        + `${s.backgrounds} 个出身槽、${s.items} 件物品、${s.lores} 条设定。`
        + (s.attributes > 0 ? '机制层已开启，开局可以分配属性点。' : '')
        + (s.dropped.length ? `　（跳过变量系统 ${s.dropped.length} 条）` : ''),
    }
  }

  /*
    SillyTavern 世界书优先判：它没有 `format` 字段，只能靠形状认
    （`{ entries: [...] }`、entries 为对象 map、或角色卡里的 character_book）。
    放在最前面，免得它掉进"既不是世界书也不是世界包"的报错里 ——
    玩家报的那个 bug 就是这么来的。
  */
  if (isSillyTavernLorebook(raw)) {
    const world = fromSillyTavernLorebook(raw)
    if (!world) {
      return {
        kind: 'error',
        message: '这份 SillyTavern 世界书里没有可用的条目（条目内容与标题都是空的）。'
          + '（ST 里每条都有开关，全关掉再导出就是空的。）',
      }
    }
    return {
      kind: 'worlds',
      worlds: [world],
      message: `已导入 SillyTavern 世界书《${world.title}》：${world.lores.length} 条知识条目。`,
      note: 'ST 的**关键词触发在本作不生效** —— 这些条目会全量注入提示词，'
        + '触发词只作为「触发词：…」一行留在条目正文里备查。',
    }
  }

  /*
    ST 的「预设」和「世界书」是两样东西：
    预设写的是"**怎么写**"（temperature / prompts[] / prompt_order），
    世界书装的是"写什么"。所以预设存进叙事预设库，不进卡片墙。
  */
  if (isSillyTavernPreset(raw)) {
    const preset = stPresetToNarrativePreset(raw, file.name)
    if (!preset) {
      return {
        kind: 'error',
        message: '这是一份 SillyTavern 提示词预设，但里面的条目全是停用的或空的 —— 没有可转换的内容。'
          + '（预设的条目在 ST 里用开关控制，去 ST 里打开再导出一次即可。）',
      }
    }
    const c = preset.counts
    return {
      kind: 'preset',
      preset,
      message: `这是一份 SillyTavern **提示词预设**（不是世界书），已存进「叙事预设」并自动启用：`
        + `《${preset.name}》${c.total} 条启用条目 —— 规则 ${c.rules} 条、文风 ${c.style} 条、`
        + `其余 ${c.other} 条只存档不注入。下一轮生成即生效。`,
    }
  }

  const o = raw as Record<string, unknown>

  // 本作自己的世界书（format: deng-xu-worldbook）
  if (o?.format === 'deng-xu-worldbook') {
    const book = parseWorldbook(raw)
    if (!book.ok) return { kind: 'error', message: book.error || '世界书校验失败' }
    const asPack = worldbookToPack(book.book!)
    return {
      kind: 'worlds',
      worlds: asPack.worlds,
      message: `已导入世界书《${book.book!.title}》：新增 ${asPack.worlds.length} 个世界。`
        + (book.summary ? '（' + book.summary + '）' : ''),
    }
  }

  // 本作的世界包
  const pack = validatePack(raw)
  if (pack.ok) {
    return {
      kind: 'worlds',
      worlds: pack.worlds || [],
      message: packMessage(pack.worlds || [], pack.note),
    }
  }

  /*
    ── 最后是"一把世界卡" ──

    三种形状都要认：单卡、数组、以及老版本的 `format: pale-notes-bundle`
    卡包。这一段是从 `StartScreen.handleImport` 搬过来的 —— 那里原本
    只做这件事，现在合并进来，两个入口的行为就一致了。
  */
  const looksLikeCard = (w: any) => w && typeof w === 'object' && typeof w.title === 'string'

  const collected: WorldCard[] = []
  if (o?.format === 'pale-notes-bundle') {
    const bundle = raw as { world?: WorldCard; worlds?: WorldCard[] }
    if (looksLikeCard(bundle.world)) collected.push(bundle.world as WorldCard)
    if (Array.isArray(bundle.worlds)) collected.push(...bundle.worlds.filter(looksLikeCard))
  } else if (Array.isArray(raw)) {
    collected.push(...raw.filter(looksLikeCard))
  } else if (looksLikeCard(raw)) {
    collected.push(raw as WorldCard)
  }

  if (!collected.length) {
    return {
      kind: 'error',
      message: '认不出这个文件。' + ACCEPTS_HINT,
    }
  }

  return {
    kind: 'worlds',
    worlds: collected,
    message: `已导入 ${collected.length} 张世界卡。`,
  }
}
