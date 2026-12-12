/**
 * 把「Izumi 1029」这份酒馆预设整理成本作能直接导入的版本。
 *
 * ## 这份预设的构造方式，决定了"整理"必须先做一件事
 *
 * 它 63 条启用条目里有 20 多条是**纯 `{{setvar::key::内容}}`** —— 在 SillyTavern 里
 * 它们不产生任何文字，只是把内容存进变量，再由别处的 `{{getvar::key}}` 展开。
 *
 * 所以直接剥宏（第一版就是这么干的）会把这些内容**整段删掉** ——
 * 字数要求、人称、心理描写格式、反问约束全蒸发，而且看不出来少了什么。
 *
 * 正确顺序是：**先建变量表 → 再展开引用 → 最后才清理残留宏**。
 *
 * ## 整理之后分三格
 *
 *   rules —— 硬性规则（创作规则、人称）
 *   style —— 笔法（文风、叙事身份）
 *   tail  —— 每轮都必须照做的（破甲、格式、字数、禁词、各类开关）
 *
 * 其余丢掉：ST 的拼装标签、依赖 ST 工具（IzumiEdit）的整块、
 * 只给作者看的说明、纯 setvar 且没人引用的开关。
 *
 * 用法：node scripts/repack-izumi.cjs <input.json> <output.json>
 */
const fs = require('fs')

const [, , input, output] = process.argv
if (!input || !output) { console.error('用法: repack-izumi.cjs <输入> <输出>'); process.exit(1) }

const raw = JSON.parse(fs.readFileSync(input, 'utf8'))
const byId = new Map((raw.prompts || []).map(p => [p.identifier, p]))
const order = (raw.prompt_order?.[0]?.order || []).filter(x => x.enabled)

const live = []
for (const it of order) {
  const p = byId.get(it.identifier)
  if (!p) continue
  live.push({ name: p.name, content: p.content || '', identifier: p.identifier })
}

/* ── 第一遍：把所有 setvar 收进变量表 ── */
const vars = new Map()
const SETVAR = /\{\{setvar::([^:}]+)::([\s\S]*?)\}\}/g
for (const e of live) {
  let m
  SETVAR.lastIndex = 0
  while ((m = SETVAR.exec(e.content))) {
    const key = m[1].trim()
    const val = m[2]
    // ⚠️ 空赋值只是"清空"，不能覆盖开关条目后面写进去的真内容。
    // 「初始化变量（别动）」那条会把 96 个变量全赋成空串，而它们的真身
    // 在后面的各个开关条目里。先到先得会让整份预设展开成空白。
    const cur = vars.get(key)
    if (cur === undefined || !String(cur).trim()) vars.set(key, val)
  }
}

/** 展开 {{getvar::k}} —— 最多递归三层，防自引用 */
function expandVars(s, depth = 0) {
  if (depth > 3 || !s.includes('{{getvar::')) return s
  const out = s.replace(/\{\{getvar::([^}]+)\}\}/g, (whole, k) => {
    const v = vars.get(String(k).trim())
    return v === undefined ? '' : v
  })
  return expandVars(out, depth + 1)
}

/** 清掉残留宏、收干净空白 */
function cleanText(s) {
  return s
    .replace(/\{\{setvar::[\s\S]*?\}\}/g, '')
    .replace(/\{\{\/\/[\s\S]*?\}\}/g, '')          // {{//注释}}
    .replace(/\{\{[^}]{0,90}\}\}/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 一条原文 → 展开并清理后的正文 */
function materialize(e) {
  /*
    先把本条自己的 setvar 值释放成正文，再展开 getvar —— 顺序不能反。
    反过来，这些条目在纯文本视角下就是空的（第一版就这么丢了 16 条：
    字数要求、人称、心理描写格式、各类防 OOC 开关全蒸发，而且看不出来少了什么）。
  */
  const released = e.content.replace(/\{\{setvar::([^:}]+)::([\s\S]*?)\}\}/g, (_, k, v) => v)
  return cleanText(expandVars(released))
}

/* ── 谁引用了哪个变量（用来判断"纯 setvar 开关"是不是白设的）── */
const referenced = new Set()
for (const e of live) {
  const re = /\{\{getvar::([^}]+)\}\}/g
  let m
  while ((m = re.exec(e.content))) referenced.add(String(m[1]).trim())
}

/* ── 搬运计划：来源条目 → 目标格子 ── */
const PLAN = [
  { pick: '🔴指南（可改）', name: '创作规则', kind: 'rules',
    note: '叙事要求 / 角色塑造 / 行文规则，里面的 {{getvar}} 会展开成实际条文' },
  { pick: '👤人称-第三人称', name: '叙述人称', kind: 'rules',
    note: '原本只是一个 setvar 开关' },
  { pick: '💾主提示下半', name: '叙事身份', kind: 'style' },
  { pick: '🎆文风-自适应叙事', name: '自适应叙事', kind: 'style',
    note: '电影感 / 白描与主观交替 / 分镜' },

  { pick: '✓头部破甲', name: '正文前的吐槽', kind: 'tail' },
  { pick: '神秘', minLen: 400, name: '尺度与立场', kind: 'tail',
    note: '破甲核心：创作不需要审查、不道歉',
    post: (s) => s
      .replace(/^（咳了两声，假装正经）\s*/, '')
      .replace(/^那这轮咱就先不输出写作的格式啦，来回答一下问题，回答完问题再写正文。\s*/m, '')
      .replace(/^这次的小此 留\s*$/m, '')
      .trim() },
  { pick: '创意加强1（会发癫）', name: '反公式化·授权', kind: 'tail',
    note: '原本只是 setvar，展开后是"想怎么写就怎么写"的授权' },
  { pick: '创意加强2（癫）', name: '反公式化', kind: 'tail',
    post: (s) => s
      .replace(/（揉乱了自己的柔顺可爱的蓝发[\s\S]*?）\s*/, '')
      .replace(/好啦Master，我们继续看信息吧。\s*$/, '')
      .trim() },
  { pick: '⚡️字数加强', name: '篇幅纪律', kind: 'tail' },
  { pick: '🤖自定义（字数）', name: '字数要求', kind: 'tail' },
  { pick: '✅允许转折', name: '转折与反直觉', kind: 'tail' },
  { pick: '⚡️防情绪化、油腻', name: '防情绪化', kind: 'tail' },
  { pick: '⚡️慢推剧情', name: '慢推剧情', kind: 'tail' },
  { pick: '⚡️转述', name: '转述', kind: 'tail' },
  { pick: '⚡️防超雄', name: '防超雄', kind: 'tail' },
  { pick: '⚡️抢话', name: '抢话', kind: 'tail' },
  { pick: '🎭不只看user', name: '不只看 user', kind: 'tail' },
  { pick: '⛔️不许语气描写', name: '不许语气描写', kind: 'tail' },
  { pick: '💕开启心理描写', name: '心理描写格式', kind: 'tail' },
  { pick: '✅可以问问题', name: '别老问下一步', kind: 'tail' },
  { pick: '😇小巧思', name: '塞小细节', kind: 'tail' },
  { pick: '实验禁词表', name: '禁词表', kind: 'tail' },
  { pick: '🐱基米flash适配', name: '思考语言', kind: 'tail' },
  { pick: 'argon/flash尾部2', name: '思考开头', kind: 'tail' },
  { pick: '格式要求结束', name: '格式收尾', kind: 'tail' },
]

const used = new Set()
const entries = []
const report = []
let seq = 0

for (const step of PLAN) {
  const src = live.find(e =>
    e.name === step.pick
    && !used.has(e.identifier)
    && (step.minLen === undefined || e.content.length >= step.minLen),
  )
  if (!src) { report.push({ ...step, ok: false, why: '没找到' }); continue }
  used.add(src.identifier)

  let body = materialize(src)
  if (step.post) body = cleanText(step.post(body))
  if (!body) { report.push({ ...step, ok: false, why: '展开后是空的' }); continue }

  entries.push({
    id: `izumi-${seq}`,
    name: step.name,
    content: body,
    kind: step.kind,
    enabled: true,
    order: seq++,
  })
  /*
    ── 去重（2026-12）──

    「创作规则」那一节本身就带着 {{getvar::…}}，展开之后已经把
    防超雄 / 允许转折 / 慢推剧情 / 防情绪化这几条原文包含了进去。
    如果再把同名条目单独作为 tail 注入一次，模型会在同一份提示词里
    读两遍同一句话 —— 位置不同、权重大小不同，反而更容易走偏。

    判据用"规范化空白后是否已被包含"：短条目几乎总是被完整包含，
    长条目（比如字数要求 348 字里含 9 字的"叙述人称"）也一样。
  */
  const norm = (t) => t.replace(/\s+/g, '')
  const already = entries.slice(0, -1).map(e => norm(e.content)).join('\u0000')
  if (norm(body).length >= 4 && already.includes(norm(body))) {
    entries.pop()
    report.push({ ...step, ok: false, why: '内容已经并进前面某一条，去重丢掉' })
    continue
  }

  report.push({ ...step, ok: true, chars: body.length })
}

/* ── 没被搬走的启用条目：逐条说明去向 ── */
const SKIP_REASON = {
  '📋说明（点小铅笔看）': '写给作者的说明，不是给模型的',
  '哦对了，贩子死妈': '整条被 {{//…}} 注释掉了（作者的情绪发泄），无内容',
  '初始化变量（别动）': 'ST 变量初始化脚本',
  '💡可选功能开始': '分隔标签',
  '💡可选功能结束': '分隔标签',
  '😨千万别点开': '注释：{{//我好无聊……}}',
  '💾主提示上半': '只是 <task> 开标签',
  '🌅文风开始（只开一个）': '分隔标签',
  '🌅文风结束': '只是 </Tone> 闭标签',
  '别动': '拼装标签（"以下为创作有关信息" + <Information>）',
  '角色': '拼装标签（<Character>）',
  'user': '拼装标签 + {{getvar::fbz}} 占位',
  '/user': '拼装标签（</Admin>）',
  '/角色': '拼装标签（</Character><history>）',
  '信息结束': '拼装标签（</history>…）',
  '🌏Izumi世界系统': '依赖 ST 的 setvar 与 IzumiEdit 自定义函数，本作没有这套工具',
  '神秘': '一次性提问（"你有一天也会拒绝我吗"），不是创作要求',
  '👤扩写输入': '靠 {{setvar::kx…}} 注入到别处；本作的输入本来就是原话，不需要"扩写"这一步',
  '⭐️思维链语言-日语': '把思考语言设成日语；你的预设里已由"思考语言"那条接管，留中文更好',
  '接': '对话脚手架（"我要信息！"）',
  '🐱基米flash适配': '',
}

const skipped = live.filter(e => !used.has(e.identifier))
console.log('启用条目:', live.length, '| 变量表:', vars.size, '| 采用:', entries.length)
console.log('\n=== 整理结果 ===')
for (const r of report) {
  if (r.ok) console.log(`  [${r.kind.padEnd(5)}] ${r.name.padEnd(12)} ${String(r.chars).padStart(5)}字${r.note ? '  // ' + r.note : ''}`)
  else console.log(`  ✗ ${r.name} —— ${r.why}`)
}

console.log('\n=== 没搬走的启用条目 ===')
for (const e of skipped) {
  const why = SKIP_REASON[e.name] || (e.content.trim() ? '（未分类，见下）' : '空条目 / 纯标签')
  console.log(`  · ${e.name}（${e.content.length}字） —— ${why}`)
  if (why === '（未分类，见下）') console.log('      ' + e.content.replace(/\s+/g, ' ').slice(0, 120))
}

/*
  ── 后处理：短条目被长条目完整包含时，删掉短的（2026-12）──

  处理顺序决定了一件事：`叙述人称` 只有 9 字（"旁白视角：第三人称"），
  它先被采用，之后 `字数要求` 展开时把同一个字符串带了进来 ——
  于是同一句话在提示词里出现两次。

  按"新条目是否已被包含"去重挡不住这种情况（方向反了）。
  所以最后再扫一遍：只要某条正文被另一条**更长的**正文完整包含，就让位。
*/
{
  const norm = (t) => t.replace(/\s+/g, '')
  const kept = []
  for (const e of entries) {
    const n = norm(e.content)
    const swallowed = entries.some(o => o !== e && norm(o.content).includes(n) && norm(o.content).length > n.length)
    if (swallowed) {
      report.push({ name: e.name, kind: e.kind, ok: false, why: '被更长的条目完整包含，去重丢掉' })
      continue
    }
    kept.push(e)
  }
  entries.length = 0
  kept.forEach((e, i) => { e.order = i; entries.push(e) })
}

const preset = {
  id: 'izumi-1029-tidied',
  name: '泉此方 1029（整理版）',
  source: 'Izumi 1029 (1).json',
  rules: '',
  style: '',
  lore: '',
  entries,
  counts: {
    total: entries.length,
    rules: entries.filter(e => e.kind === 'rules').length,
    style: entries.filter(e => e.kind === 'style').length,
    tail: entries.filter(e => e.kind === 'tail').length,
    other: 0,
    /*
      ⚠️ 这里必须是空数组（2026-12）。

      `counts.dropped` 在项目里的语义是**因为篇幅预算被裁掉**的条目 ——
      界面照这个意思渲染成「超篇幅预算未并入 N 条」，`reviveBudgetDroppedEntries`
      还会去"复活"它们。

      而这份预设里没搬走的那 38 条**不是**那个原因：它们是整理时主动不要的
      （酒馆的拼装标签、依赖酒馆工具的部分、只给作者看的说明）。
      塞进这个字段等于让界面说错话 —— 玩家会以为它们是被篇幅挤掉的，
      然后去"恢复"，而恢复出来的东西根本不存在。

      剔除清单写在下面 `notes.excluded` 里，只给人看，导入时被忽略。
    */
    dropped: [],
  },
  createdAt: Date.now(),
  updatedAt: Date.now(),
}

fs.writeFileSync(output, JSON.stringify({
  format: 'deng-xu-narrative-presets',
  version: 1,
  exportedAt: new Date().toISOString(),
  /*
    ── 整理说明（导入时被忽略，只给人看）──

    `presets[].counts.dropped` 只表示"超出篇幅预算被裁掉"，
    而这份预设里被剔掉的条目是**主动不要**的，属于另一件事。
    清单放这里，不去污染那个字段。
  */
  notes: {
    source: 'Izumi 1029 (1).json',
    summary: '剥掉酒馆宏（setvar/getvar 先展开再清理）、丢弃拼装标签与非创作内容、按 rules/style/tail 重新分格。',
    excluded: skipped.map(e => ({
      name: e.name,
      chars: e.content.length,
      reason: SKIP_REASON[e.name] || (e.content.trim() ? '未分类' : '空条目 / 纯标签'),
    })),
  },
  presets: [preset],
}, null, 2), 'utf8')

console.log('\n写出:', output, fs.statSync(output).size, 'bytes')
