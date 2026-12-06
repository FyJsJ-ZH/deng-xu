import { addPlugin } from './registry'
import type { ImportOutcome, PluginKind } from './types'

/*
  ── 导入：认出"这不是插件"比认出插件更重要 ──────────────────

  酒馆生态里的 .json 长得都差不多，玩家手里也只有一个"我下载的文件"。
  所以导入这条路的第一职责是**分流**：

    是脚本      → 装进插件页
    是预设      → 告诉玩家"这个去『叙事预设』导"，并把文件名带上
    是角色卡    → 同上，去卡片库
    是世界书    → 同上

  不这么做的话，玩家把预设丢进插件页会看到"执行失败：Unexpected token o"，
  然后以为整个功能是坏的。**认错了比不认更伤人**。
*/

/** 这个 JSON 字符串大概是哪种东西 —— 只用于给玩家看的分流提示 */
export function sniffJsonKind(text: string): 'script' | 'preset' | 'card' | 'world' | 'dengxu-plugin' | 'unknown' {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return 'unknown'
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'unknown'
  const o = data as Record<string, unknown>

  if (o.dengxuPlugin) return 'dengxu-plugin'
  // 酒馆扩展脚本 / 正则脚本
  if (o.type === 'script' && typeof o.content === 'string') return 'script'
  if (o.type === 'regex' || (Array.isArray(o) && o.length && (o[0] as Record<string, unknown>)?.findRegex)) return 'script'
  // 酒馆预设：prompts 数组 + prompt_order
  if (Array.isArray(o.prompts) || Array.isArray(o.prompt_order)) return 'preset'
  // 角色卡
  if (o.spec === 'chara_card_v2' || o.spec === 'chara_card_v3') return 'card'
  if (typeof o.name === 'string' && (typeof o.description === 'string' || typeof o.first_mes === 'string')) return 'card'
  // 世界书
  if (o.entries && typeof o.entries === 'object') return 'world'
  return 'unknown'
}

export interface ParseResult {
  kind: PluginKind
  name: string
  version: string
  code: string
}

/**
 * 把一个文件内容解析成插件。解析不了返回带 `message` 的结果，不抛错。
 */
export function parsePluginFile(fileName: string, text: string): ParseResult | { error: string; redirectTo?: ImportOutcome['redirectTo'] } {
  const trimmed = text.trim()
  if (!trimmed) return { error: '文件是空的' }

  const baseName = fileName.replace(/\.[^.]+$/, '')

  // ── 本作自己的导出格式：原样还原 ──
  if (trimmed.startsWith('{') && trimmed.includes('dengxuPlugin')) {
    try {
      const o = JSON.parse(trimmed) as Record<string, unknown>
      if (typeof o.code !== 'string' || !o.code) return { error: '导出文件里没有源码' }
      return {
        kind: (typeof o.kind === 'string' ? o.kind : 'js') as PluginKind,
        name: String(o.name || baseName),
        version: String(o.version || ''),
        code: o.code,
      }
    } catch {
      return { error: '导出文件不是合法的 JSON' }
    }
  }

  // ── 酒馆脚本：`{type:'script', content:'(function(){...})()'}` ──
  if (trimmed.startsWith('{')) {
    try {
      const o = JSON.parse(trimmed) as Record<string, unknown>
      const content = typeof o.content === 'string' ? o.content : null
      const scriptType = typeof o.type === 'string' ? o.type : ''
      if (content && (scriptType === 'script' || scriptType === 'regex' || !('prompts' in o))) {
        return {
          kind: 'stscript',
          name: String(o.name || baseName),
          version: String(o.version || ''),
          code: content,
        }
      }
    } catch {
      /* 不是 JSON，往下走当裸 JS */
    }

    const guess = sniffJsonKind(trimmed)
    if (guess === 'preset') {
      return { error: '这是一个酒馆**预设**（提示词），不是插件。它该去「叙事预设 → 导入」。', redirectTo: 'preset' }
    }
    if (guess === 'card') {
      return { error: '这是一张**角色卡**，该去卡片库导入。', redirectTo: 'card' }
    }
    if (guess === 'world') {
      return { error: '这是一本**世界书**，该去卡片库 / 世界书导入。', redirectTo: 'world' }
    }
  }

  // ── 裸 JS：`(function(){...})()` 或 `(() => {...})()` 或带 `export default` ──
  const looksJs =
    /^\(\s*(?:async\s*)?(?:function|\()/.test(trimmed) ||
    /^!function/.test(trimmed) ||
    /^(?:\/\/|\/\*|["']use strict)/.test(trimmed) ||
    /^import\s|^export\s/.test(trimmed) ||
    /\bfunction\s*\w*\s*\(/.test(trimmed.slice(0, 2000))

  if (looksJs) {
    // `export default` 不能直接 eval —— 剥掉它，剩下的就是表达式
    const code = trimmed.replace(/^\s*export\s+default\s+/m, 'return ')
    const nameMatch = /SCRIPT_NAME\s*=\s*['"`]([^'"`]+)['"`]/.exec(code)
    const verMatch = /VERSION\s*=\s*['"`]([^'"`]+)['"`]/.exec(code)
    return {
      kind: 'js',
      name: nameMatch?.[1] || baseName,
      version: verMatch?.[1] || '',
      code,
    }
  }

  return { error: '认不出这是什么文件。插件应该是一段 JS，或者酒馆的扩展脚本 JSON。' }
}

/** 一次导入一个文件：解析 → 落库。返回给面板看的结论。 */
export async function importPluginFile(fileName: string, text: string): Promise<ImportOutcome> {
  const parsed = parsePluginFile(fileName, text)
  if ('error' in parsed) {
    return { file: fileName, ok: false, message: parsed.error, redirectTo: parsed.redirectTo }
  }
  const sizeKb = Math.round(parsed.code.length / 1024)
  const meta = await addPlugin({
    name: parsed.name,
    version: parsed.version,
    kind: parsed.kind,
    code: parsed.code,
  })
  return {
    file: fileName,
    ok: true,
    what: `${labelOf(parsed.kind)} · ${parsed.name}${parsed.version ? ` v${parsed.version}` : ''} · ${sizeKb} KB`,
    message: meta.enabled ? '已启用，刷新后完全生效' : '已导入（未启用）',
    id: meta.id,
  }
}

export function labelOf(kind: PluginKind): string {
  if (kind === 'stscript') return '酒馆脚本'
  if (kind === 'hook') return '本作钩子'
  return 'JS 脚本'
}
