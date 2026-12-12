/**
 * 一次性审计：把一份酒馆预设跑过本作的转换器，逐条看它被分到哪一格。
 *
 * 用法：
 *   npx esbuild scripts/audit-preset.ts --bundle --platform=node --format=esm \
 *     --outfile=.check/audit-preset.mjs --alias:@=./src && node .check/audit-preset.mjs <file.json>
 */
import fs from 'node:fs'
import { stPresetToNarrativePreset } from '@/utils/stPreset'

const p = process.argv[2]
if (!p) { console.error('需要文件路径'); process.exit(1) }

const raw = JSON.parse(fs.readFileSync(p, 'utf8'))
const preset = stPresetToNarrativePreset(raw, 'Izumi 1029.json')
if (!preset) { console.error('转换结果为空'); process.exit(1) }

console.log('name:', preset.name)
console.log('counts:', JSON.stringify(preset.counts))
console.log('rules 段长度:', (preset.rules || '').length)
console.log('style 段长度:', (preset.style || '').length)
console.log('lore 段长度:', (preset.lore || '').length)
console.log('entries:', preset.entries.length)

const byKind: Record<string, typeof preset.entries> = {}
for (const e of preset.entries) (byKind[e.kind] ||= []).push(e)
for (const k of Object.keys(byKind)) {
  console.log(`\n=== ${k}（${byKind[k].length} 条）===`)
  for (const e of byKind[k]) {
    console.log(`${String(e.order).padStart(4)}  ${(e.enabled ? '开' : '关')}  ${String(e.content.length).padStart(5)}字  ${e.name}`)
  }
}
