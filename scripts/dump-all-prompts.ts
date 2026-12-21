/**
 * 把本作**所有**会发给模型的提示词导出来，写成 docs/提示词清单.md。
 *
 * 用真实世界卡（阿尔比恩边境）生成，所以看到的是实际注入的文本，不是拍脑袋抄的。
 *
 * 用法：
 *   npx esbuild scripts/dump-all-prompts.ts --bundle --platform=node --format=esm \
 *     --outfile=.check/dump-prompts.mjs --alias:@=./src && node .check/dump-prompts.mjs
 */
import fs from 'node:fs'
import {
  buildNarrativeSystemBody,
  buildNarrativeTail,
  buildOpeningInstruction,
  buildDataSystemPrompt,
  buildSummaryPrompt,
  buildPingPrompt,
} from '@/constants/prompts'
import { renderAntiRoute, DEFAULT_ANTI_ROUTE } from '@/utils/antiRoute'
import { albion } from '@/data/worlds/albion'
import type { PlayerCard, CharacterCard } from '@/types/cards'

const player: PlayerCard = {
  name: '测试者', gender: '男', age: '三十',
  appearance: '左眉上有道旧疤', personality: '话少',
  background: '', extra: '',
}

const world = albion
const cast: CharacterCard[] = (world.characters || []).slice(0, 2)
const aspects = Object.fromEntries((world.attributes || []).map(a => [a.id, 3]))

const out: string[] = []
const h = (n: number, t: string) => out.push(`${'#'.repeat(n)} ${t}\n`)
const fence = (lang: string, t: string) => out.push('```' + lang + '\n' + t + '\n```\n')

h(1, '灯叙 · 提示词清单')
out.push('> 由 `scripts/dump-all-prompts.ts` 用真实世界卡「阿尔比恩边境」生成。\n')
out.push('> 世界卡、预设、角色卡里作者写的文字**不算**本作自带 —— 下面标了「来源」。\n')

h(2, '一条叙事请求里都有什么')
fence('', `[system 第 0 条]
  ├─ 开场三行（叙事生成器）
  ├─ 世界观设定（世界卡）
  ├─ 人物设定（玩家卡）
  ├─ 人物关系（在场角色）
  ├─ 知识系统
  ├─ 世界规则（世界卡 rules + 预设 rules 合并）
  ├─ 性相表（世界卡）
  ├─ 他此刻的性相
  ├─ 当前章节（仅章节卡）
  ├─ 术语边界
  ├─ 剧情控制
  ├─ 叙述人称与时态
  └─ 本世界的文风要求（世界卡 customStyle + 预设文风）

[中间] 记忆（摘要 / 三层记忆 / 线索 / 历史）

[user] 玩家输入 + 上下文

[system 最后一条 = tail，贴在生成点之前]
  ├─ 输出格式
  ├─ 预设贴尾段（作者写的，可无）
  ├─ 加固层（防全知 / 去媚 / 抗截断 / 防路由，可关）
  ├─ 【格式优先】
  └─ 【尺度】`)

h(2, '一、叙事 · system（每轮都发）')
h(3, '1.1 开场三行 + 世界观设定 + 人物设定 + 人物关系 + 知识系统 + 世界规则')
fence('text', buildNarrativeSystemBody(world, cast, player, {}))
out.push('\n以上是一个**空 briefing** 的样子：没有章节卡、没有预设、没有加固层。')
out.push('真实运行时，`briefing` 还会把当前章节、预设 rules 插进来。\n')

h(2, '二、叙事 · tail（每轮，贴在生成点之前）')
h(3, '2.1 输出格式（项目自带）')
fence('text', buildNarrativeTail(world, cast, player, {}))

h(3, '2.2 加固层 · 四档全开时的样子（antiRoute）')
out.push('默认**全关**，全关时一个字都不注入。下面是四档全开 + 反 OOC 开启时的渲染结果：\n')
const antiAll = renderAntiRoute({
  ...DEFAULT_ANTI_ROUTE,
  know: 'strong', charm: 'strong', trunc: 'strong', refract: 'strong', ooc: true, oocRoll: true,
} as any, { userName: player.name, cast: cast.map(c => c.name), replyLength: 1800, seed: 't1|w1' })
fence('text', antiAll)
const antiLite = renderAntiRoute({
  ...DEFAULT_ANTI_ROUTE,
  know: 'lite', charm: 'lite', trunc: 'lite', refract: 'lite',
} as any, { userName: player.name, cast: cast.map(c => c.name), replyLength: 1800, seed: 't1|w1' })
h(3, '2.3 加固层 · 轻档（四档 lite）')
fence('text', antiLite)

h(2, '三、第一幕 · 开局指令（只在第一幕注入）')
out.push('来源：`buildOpeningInstruction()`。第一幕之后就不再出现。\n')
out.push('> 「- 结尾留一个明确的、必须马上回应的钩子。」就在这一节的「创作要求」里。\n')
fence('text', buildOpeningInstruction(world, player, cast, {}, {}))

h(2, '四、数据结算 · system（每轮一次）')
out.push('来源：`buildDataSystemPrompt()`。它只管输出 JSON 的协议，不含世界观文字。\n')
fence('text', buildDataSystemPrompt(world, aspects))

h(2, '五、摘要（每 6 轮一次）')
out.push('来源：`buildSummaryPrompt()`。下面是空摘要 + 一段示例正文时的样子：\n')
fence('text', buildSummaryPrompt('', '（上一轮的叙事正文，示例略）'))

h(2, '六、连通性探测')
fence('text', buildPingPrompt())

h(2, '七、叙事 · user 消息（每轮）')
out.push('来源：`useGameEngine.ts` 的 `buildContext()`。它不是一段散文，是一个 JSON。\n')
fence('', `{
  "playerState": {
    "profile":        { name, gender, appearance },     // 玩家卡
    "background":     { 标题, 描述, 数值加成, 开局携带 }, // 开局选的出身
    "attributes":     { 属性id: 值 },
    "dominantAttribute": "最高的那一相",
    "resources":      { 资源id: { 名称, 当前, 上限 } },
    "inventory":      [{ id, name }],
    "tags":           [...],
    "story":          { chapter, activeEventId },
    "knownFacts":     [...],
    "readBooks":      [...],
    "masteredLores":  [...],
    "rites":          [...],
    "languages":      [...],
    "relationships":  [在场角色],
    "unlockedDoors":  [...]
  },
  "worldState": { location, sceneId, time, identity, turnsSinceLastMajorEvent },
  "userAction":       "玩家这一轮输入的原话",
  "storyContext":     "第一幕还会拼上 buildOpeningInstruction() 的全文",  // 可缺省
  "previousSummary":  "前情摘要",                                        // 可缺省
  "currentMemory":    { bonds, threads, timeline, dossiers },
  "turn":             N
}`)

h(2, '八、谁写的什么：来源对照')
out.push(`| 块 | 来源 | 频率 |
|---|---|---|
| 开场三行 | 项目自带（\`prompts.ts\`） | 每轮 |
| 世界观 / 人物 / 关系 | 世界卡 + 玩家卡 | 每轮 |
| 知识系统 | 项目自带 | 每轮 |
| 世界规则 | 世界卡 rules + 预设 rules（\`withNarrativePreset\` 合并） | 每轮 |
| 性相表、当前性相 | 世界卡数据 | 每轮 |
| 当前章节 | 世界卡的章节卡 | 有章节时 |
| 术语边界 | 项目自带 | 每轮 |
| 剧情控制 | 项目自带 | 每轮 |
| 叙述人称与时态 | 项目自带（读世界卡 \`narrative.pov\`） | 每轮 |
| 本世界的文风要求 | 世界卡 \`customStyle\` + 预设 style 段 | 每轮 |
| 输出格式 | 项目自带（\`buildNarrativeTail\`） | 每轮 |
| 预设贴尾段 | 你导入的预设 | 每轮 |
| 加固层 | 项目自带（\`antiRoute.ts\`），你在面板上开 | 开了才注入 |
| 【格式优先】/【尺度】 | 项目自带（\`prompts.ts\` 末尾） | 有预设/加固时 |
| 开局指令 | 项目自带（\`buildOpeningInstruction\`） | **仅第一幕** |
| 数据结算协议 | 项目自带（\`buildDataSystemPrompt\`） | 每轮结算 |
| 摘要提示 | 项目自带（\`buildSummaryPrompt\`） | 每 6 轮 |
| 探测 | 项目自带（\`buildPingPrompt\`） | 测试连接时 |

## 已经被删掉的

- \`### 核心原则：清晰第一，风格第二\`
- \`### 动态指令优先级\`
- \`### 写作协议 (Writing Protocol)\`（物理事实优先 / 节奏 / 感官细节 / 正反对照）
- 开场那句「由"天气工厂"风格驱动的纯叙事生成器」里的风格标签
`)

fs.writeFileSync('docs/提示词清单.md', out.join('\n'), 'utf8')
console.log('写出 docs/提示词清单.md', fs.statSync('docs/提示词清单.md').size, 'bytes')
console.log('段数:', out.length)
