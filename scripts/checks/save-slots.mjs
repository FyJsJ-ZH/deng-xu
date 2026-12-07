import './_ws-shim.mjs'
/*
 * Save slots walkthrough (2026-12).
 *
 * Switching a slot reloads the page, so this cannot be a pure "click and
 * assert" test -- the tab dies halfway through. Instead:
 *
 *   pass 1: seed progress, make two slots, switch to the first one,
 *           then let the reload happen.
 *   pass 2: after reload, verify the OTHER save is live (history length,
 *           active slot id, auto-enter flag consumed).
 *
 * That two-pass shape is the only way to catch the bug this feature is
 * most likely to have: "switched but localStorage was never rewritten".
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
    '/usr/bin/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean)
  for (const c of cands) { try { if (fs.existsSync(c)) return c } catch { /* next */ } }
  throw new Error('cannot find Edge/Chrome; set EDGE_PATH')
})()
const PORT = Number(process.env.CDP_PORT || 9742)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const getJson = u => new Promise((res, rej) => {
  http.get(u, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)) } catch (e) { rej(e) } }) }).on('error', rej)
})

fs.mkdirSync(OUT, { recursive: true })
const PROFILE = profileDir('save-slots')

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
await sleep(3500)

// ── pass 1: seed progress + build two slots ──
const seeded = await ev(`(async () => {
  const st = window.__gameStore.getState();
  // 造一局 3 轮的历史
  const history = [];
  for (let i = 0; i < 3; i++) {
    history.push({ role: 'user', content: '行动 ' + (i + 1) });
    history.push({ role: 'assistant', content: '描写 ' + (i + 1) });
  }
  st.setPlayerProfile?.('测试者', '男', '', null);
  window.__gameStore.setState({ history, playerName: '测试者' });
  /*
    世界卡要造完整一点。只给 title 的话，游戏界面一渲染就会撞
    world.story.urgencyAfterTurns 读空 —— 那条报错看着像产品 bug，
    其实是测试数据缺字段，会把真正的异常淹掉。
  */
  window.__sessionStore.setState({
    world: {
      id: 'w-test', title: '雾都 1905', tagline: '',
      worldLore: '测试', rules: '',
      attributes: [], resources: [], backgrounds: [], attributePoints: 0,
      items: [], lores: [], characters: [],
      story: {
        atmosphere: '', mainQuest: '', enableStages: false, stages: [],
        enableChoices: true, urgencyAfterTurns: 0, openerSlot: '', openingSeeds: {},
      },
      narrative: { pov: 'third', tense: 'present', replyLength: 1800, customStyle: '' },
      enableMechanics: false, avatarStyle: 'ink', avatarTone: '#000',
      createdAt: 0, updatedAt: 0, builtin: true,
    },
  });

  // 第一个槽由 ensureFirstSlot 自动创建
  const first = await window.__slots.ensureFirstSlot();
  const list1 = window.__slots.getSlotList();

  // 再玩到 5 轮，另存为第二个槽
  const h2 = history.concat([{ role: 'user', content: '行动 4' }, { role: 'assistant', content: '描写 4' }]);
  window.__gameStore.setState({ history: h2 });
  const second = await window.__slots.saveCurrentToSlot(null, '第二个局');
  window.__slots.setActiveSlotId(second.id);
  const list2 = window.__slots.getSlotList();

  return { first, list1Count: list1.length, second, list2Count: list2.length };
})()`)
if (seeded?.__threw) { console.log('seed threw:', seeded.__threw); failures++ }
ok('first slot auto-created from existing progress', seeded?.first?.turns === 3, JSON.stringify({ turns: seeded?.first?.turns, name: seeded?.first?.name }))
ok('second slot saved', seeded?.second?.name === '第二个局' && seeded?.second?.turns === 4, JSON.stringify({ name: seeded?.second?.name, turns: seeded?.second?.turns }))
ok('two slots in the list', seeded?.list2Count === 2, 'count=' + seeded?.list2Count)

// panel must show both -- it lives on its own screen now, reached from the main menu
await ev(`(() => {
  try {
    window.__gameStore.setState({ isGameStarted: false });
    window.__navStore.getState().reset?.();
    window.__navStore.getState().push({ name: 'slots' });
  } catch (e) {}
  return 1;
})()`)
await sleep(1200)
const panel1 = await ev(`(() => {
  // textContent, not innerText: the panel may be below the fold and
  // innerText skips anything not rendered in the layout box
  const t = document.body.textContent || '';
  return {
    hasSlots: t.includes('存档槽'),
    hasSecond: t.includes('第二个局'),
    hasSwitch: t.includes('切换到这里'),
  };
})()`)
ok('slot list renders on its own screen', panel1?.hasSlots === true && panel1?.hasSecond === true, JSON.stringify(panel1))
ok('inactive slot offers a switch button', panel1?.hasSwitch === true, JSON.stringify({ hasSwitch: panel1?.hasSwitch }))

// ── switch to the FIRST slot: this reloads the page ──
const beforeSwitch = await ev(`(async () => {
  const first = window.__slots.getSlotList().find(s => s.name.indexOf('第二个局') < 0);
  const r = await window.__slots.switchToSlot(first ? first.id : window.__slots.getSlotList()[0].id);
  return { ok: r.ok, error: r.error, target: first ? first.name : '(unknown)' };
})()`)
ok('switch reported ok', beforeSwitch?.ok === true, JSON.stringify(beforeSwitch))

/*
  switchToSlot 只负责把数据换掉，reload 由调用方做
  （按钮那边是 setTimeout，这里是脚本，所以自己来）。
  少了这一步，内存里的 store 还是旧的，读出来的一定是切换前那份。
*/
await send('Page.reload')
await sleep(4500)

// ── pass 2: after reload ──
const after = await ev(`(() => {
  const g = window.__gameStore.getState();
  return {
    historyLen: g.history.length,
    activeName: (window.__slots.getSlotList().find(s => s.id === window.__slots.getActiveSlotId()) || {}).name,
    isGameStarted: g.isGameStarted,
    autoEnterLeft: (() => { try { return sessionStorage.getItem('pale-notes-auto-enter') } catch { return 'x' } })(),
  };
})()`)
ok('live history is the FIRST slot (3 turns = 6 msgs)', after?.historyLen === 6, 'len=' + after?.historyLen)
ok('active slot points at the first one', typeof after?.activeName === 'string' && after.activeName.indexOf('第二个局') < 0, 'active=' + after?.activeName)
ok('auto-enter flag was consumed (not left behind)', after?.autoEnterLeft === null, 'flag=' + after?.autoEnterLeft)
ok('game screen reopened automatically', after?.isGameStarted === true, 'started=' + after?.isGameStarted)

// the other slot must have been written back before switching
const kept = await ev(`(async () => {
  const list = await window.__slots.loadSlotList();
  const second = list.find(s => s.name === '第二个局');
  return second ? { turns: second.turns, bytes: second.bytes } : null;
})()`)
ok('the slot we left still holds its own progress', kept?.turns === 4, JSON.stringify(kept))

// screenshot of the slot screen (viewport only -- a full-page capture would
// include every world card and the auto-opened settings modal)
try {
  await ev(`(() => {
    try {
      window.__uiStore.getState().setApiKeyModalOpen(false);
      window.__gameStore.setState({ isGameStarted: false });
      window.__navStore.getState().reset?.();
      window.__navStore.getState().push({ name: 'slots' });
    } catch (e) {}
    return 1;
  })()`)
  await sleep(1400)
  await send('Emulation.setDeviceMetricsOverride', { width: 430, height: 932, deviceScaleFactor: 2, mobile: true })
  await sleep(500)
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  const data = shot?.result?.data
  if (data) {
    const file = path.join(OUT, 'save-slots.png')
    fs.writeFileSync(file, Buffer.from(data, 'base64'))
    console.log('shot ->', file)
  }
} catch (e) {
  console.log('screenshot skipped:', String(e).slice(0, 90))
}

console.log('\npage errors:', pageErrors.length ? pageErrors.slice(0, 6) : 'none')
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)

try { ws.close() } catch { /* ignore */ }
edge.kill()
process.exit(failures === 0 ? 0 : 1)
