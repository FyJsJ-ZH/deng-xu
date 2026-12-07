/**
 * 量一下各种 prompt 的实际体积（2026-12）。
 *
 * 起因：玩家报「一样的模型，之前能结算，最近却经常无法结算」，
 * 而错误是「内容为空」。要判断这是"我们的输入把它撑爆了"还是
 * "上游自己回空"，得先知道每一块的字符数。
 *
 * 用法：
 *   npx esbuild scripts/measure-prompts.ts --bundle --platform=node --format=esm \
 *     --outfile=.check/measure.mjs --alias:@=./src && node .check/measure.mjs
 */
import { buildDataSystemPrompt, buildNarrativeSystemBody, buildNarrativeTail } from '@/constants/prompts'
import { albion } from '@/data/worlds/albion'
import type { PlayerCard, WorldCard } from '@/types/cards'

const player: PlayerCard = {
  name: '沈砚', gender: '男', age: '三十',
  appearance: '左眉上有道旧疤', personality: '话少',
  background: '刑部正四品', extra: '',
}

function kb(n: number): string {
  return `${n} 字符 ≈ ${Math.round(n / 1.6)} token`
}

const worlds: WorldCard[] = [albion]

for (const w of worlds) {
  const data = buildDataSystemPrompt(w, Object.fromEntries((w.attributes || []).map(a => [a.id, 3])))
  const body = buildNarrativeSystemBody(w, (w.characters || []).slice(0, 6), player, {})
  const tail = buildNarrativeTail(w, (w.characters || []).slice(0, 6), player, {})

  console.log(`\n=== ${w.title} ===`)
  console.log('世界卡字符：', w.worldLore?.length ?? 0, '/ rules:', w.rules?.length ?? 0, '/ 角色卡:', (w.characters || []).length)
  console.log('结算 system :', kb(data.length))
  console.log('叙事 system :', kb(body.length))
  console.log('叙事 tail   :', kb(tail.length))

  /*
    模拟"玩到第 N 轮"时的结算 user 消息。
    timeline 每轮至少记一条 —— 这是唯一随游玩线性增长的东西。
  */
  for (const turns of [5, 30, 80]) {
    const timeline = Array.from({ length: turns }, (_, i) => ({
      turn: i + 1,
      beat: `第 ${i + 1} 轮：他在翡翠巨树海岸边与精灵哨兵对峙，对方要求报上身份，他说了一句挑衅的话然后……`,
    }))
    const facts = Array.from({ length: Math.min(turns * 2, 120) }, (_, i) => ({
      id: `f${i}`,
      text: `第 ${i} 条已知事实：北境与精灵王庭的接壤地带最近三个月都不太平。`,
    }))
    const state = {
      attributes: {}, resources: {}, inventory: [], facts,
      story: {}, characters: [], location: 'college_hall', sceneId: 'library',
      time: { year: 1, month: 1, day: 1, hour: 9, minute: 0 },
      turn: turns,
      memory: { bonds: [], threads: [], timeline },
    }
    const chars = JSON.stringify({
      userAction: '我站起来', userActionType: 'option', narrativeOutput: '正文'.repeat(900),
      storyContext: undefined, currentState: state,
    }).length
    console.log(`结算 user @${String(turns).padStart(2)} 轮：`, kb(chars))
  }
}
