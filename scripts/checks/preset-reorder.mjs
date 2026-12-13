import './_ws-shim.mjs'
/*
 * Preset reorder walkthrough (2026-12).
 *
 * 玩家原话：「手动添加预设栏目后无法改变顺序」。
 *
 * 单测盯的是 store（order 写得进去、0 是合法值、改名不清 order）。
 * 这一套盯的是**界面**：两个箭头在不在、点下去有没有真的换位置。
 * 之前「只重试结算」的教训是——按钮不出现，单测全绿也看不出来。
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { outDir, profileDir } from './_browser.mjs'

const SITE = process.env.SITE || 'http://localhost:5199/'
const OUT = outDir()

const EDGE = (() => {
  const cands = [
    process.env.EDGE_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean)
  for (const c of cands) { try { if (fs.existsSync(c)) return c } catch { /* next */ } }
  throw new Error('cannot find Edge; set EDGE_PATH')
})()
const PORT = Number(process.env.CDP_PORT || 9751)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const getJson = u => new Promise((res, rej) => {
  http.get(u, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)) } catch (e) { rej(e) } }) }).on('error', rej)
})

fs.mkdirSync(OUT, { recursive: true })
const PROFILE = profileDir('preset-reorder')

const edge = spawn(EDGE, [
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--headless=new', '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', '--window-size=430,932', 'about:blank',
], { stdio: 'ignore' })

let v = null
for (let i = 0; i < 40; i++) { try { v = await getJson(`http://127.0.0.1:${PORT}/json/version`); break } catch { await sleep(500) } }
if (!v) { console.error('CDP never came up'); process.exit(1) }
const tabs = await getJson(`http://127.0.0.1:${PORT}/json/list`)
const ws = new WebSocket(tabs.find(x => x.type === 'page').webSocketDebuggerUrl)
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })

let id = 0
const pend = new Map()
const pageErrors = []
ws.onmessage = e => {
  const m = JSON.parse(e.data)
  if (m.method === 'Runtime.exceptionThrown') {
    pageErrors.push((m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text || '').split('\n')[0])
  }
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) }
}
const send = (m, p = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method: m, params: p })) })
const ev = async x => {
  const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true })
  if (r.result?.exceptionDetails) return { __threw: r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text }
  return r.result?.result?.value
}

let failures = 0
const ok = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ->  ' + detail : ''}`)
  if (!cond) failures++
}

await send('Runtime.enable')
await send('Page.enable')
await send('Page.navigate', { url: SITE })
await sleep(2500)
for (let i = 0; i < 30; i++) {
  const ready = await ev('typeof window.__libraryStore === "object"')
  if (ready === true) break
  await sleep(500)
}

// 造一份三条例目的预设并直接启用
const seeded = await ev(`(async () => {
  localStorage.setItem('hasSeenTutorial', '1');
  try { window.__uiStore.getState().setApiKeyModalOpen(false); window.__uiStore.getState().setShowTutorial?.(false); } catch (e) {}
  const mk = (id, name, order) => ({ id, name, content: name + ' 的正文内容，足够长到不会被当成占位。', kind: 'tail', enabled: true, order });
  await window.__libraryStore.getState().saveNarrativePreset({
    id: '', name: '排序测试', source: '__reorder-probe.json',
    rules: '', style: '', lore: '',
    entries: [mk('a', '甲', 0), mk('b', '乙', 1), mk('c', '丙', 2)],
    counts: { total: 3, rules: 0, style: 0, tail: 3, other: 0, dropped: [] },
    createdAt: Date.now(), updatedAt: Date.now(),
  }, { activate: true });
  window.__navStore.getState().reset?.();
  window.__navStore.getState().push({ name: 'presets' });
  return { ok: true };
})()`)
if (seeded?.__threw) { console.log('seed threw:', seeded.__threw); failures++ }
await sleep(1800)

// 展开那份预设
const opened = await ev(`(() => {
  // 卡片上有三个 button：启用 / 展开 / 删除。靠文字找会点到"启用"那个，
  // 所以用专门的 data 属性定位展开键。
  const btn = document.querySelector('[data-preset-expand]');
  if (!btn) return { error: 'no expand button' };
  btn.click();
  return { ok: true };
})()`)
ok('preset card found', opened?.ok === true, JSON.stringify(opened))
await sleep(900)

// 1) 箭头的数量和方向
const arrows = await ev(`(() => {
  const ups = document.querySelectorAll('[data-move-up]').length;
  const downs = document.querySelectorAll('[data-move-down]').length;
  const firstUp = document.querySelector('[data-move-up]');
  const firstDown = document.querySelector('[data-move-down]');
  return {
    ups, downs,
    firstUpDisabled: firstUp ? firstUp.disabled : null,
    firstDownDisabled: firstDown ? firstDown.disabled : null,
    order: [...document.querySelectorAll('[data-entry-id]')].map(n => n.getAttribute('aria-label')),
  };
})()`)
ok('每一条都有上下两个箭头', arrows?.ups === 3 && arrows?.downs === 3, JSON.stringify({ up: arrows?.ups, down: arrows?.downs }))
ok('第一条的「上移」是禁用的（已经在最前）', arrows?.firstUpDisabled === true, String(arrows?.firstUpDisabled))
ok('第一条的「下移」可用', arrows?.firstDownDisabled === false, String(arrows?.firstDownDisabled))
console.log('  当前顺序:', JSON.stringify(arrows?.order))

// 2) 点第一行的「下移」，应当和第二条换位
const moved = await ev(`(() => {
  const btn = document.querySelector('[data-move-down]');
  if (!btn) return { error: 'no button' };
  btn.click();
  return { ok: true };
})()`)
await sleep(1200)

const after = await ev(`(() => {
  const p = window.__libraryStore.getState().narrativePresets.find(x => x.name === '排序测试');
  const sorted = (p.entries || []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(e => e.name);
  return {
    sorted,
    orders: (p.entries || []).map(e => ({ name: e.name, order: e.order })),
    domOrder: [...document.querySelectorAll('[data-entry-id]')].map(n => n.getAttribute('aria-label')),
  };
})()`)
ok('点「下移」之后顺序真的换了', JSON.stringify(after?.sorted) === JSON.stringify(['乙', '甲', '丙']),
  JSON.stringify(after?.orders))
ok('界面跟着重排（不是只有数据变了）', JSON.stringify(after?.domOrder) === JSON.stringify(['乙', '甲', '丙']),
  JSON.stringify(after?.domOrder))

try {
  await send('Emulation.setDeviceMetricsOverride', { width: 430, height: 932, deviceScaleFactor: 2, mobile: true })
  await sleep(400)
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  const data = shot?.result?.data
  if (data) {
    const file = path.join(OUT, 'preset-reorder.png')
    fs.writeFileSync(file, Buffer.from(data, 'base64'))
    console.log('shot ->', file)
  }
} catch (e) {
  console.log('screenshot skipped:', String(e).slice(0, 80))
}

console.log('\npage errors:', pageErrors.length ? pageErrors.slice(0, 5) : 'none')
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)

try { ws.close() } catch { /* ignore */ }
edge.kill()
process.exit(failures === 0 ? 0 : 1)
