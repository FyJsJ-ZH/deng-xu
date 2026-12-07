import './_ws-shim.mjs'
/*
 * Card import walkthrough (2026-12).
 *
 * Regression for the reported bug: a SillyTavern lorebook dropped on the
 * **top import button** used to fail with "没有识别到世界卡", while the
 * bottom "导入世界包" button accepted the very same file.
 *
 * Drives the real <input type=file> via CDP `DOM.setFileInputFiles` --
 * clicking a file dialog is not scriptable, but setting the input is, and
 * the change handler is the same code path the player triggers.
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { outDir, profileDir } from './_browser.mjs'

const SITE = process.env.SITE || 'http://localhost:5199/'
const FIXTURE = process.env.FIXTURE || 'D:\\工作区\\.tmp\\st-lorebook-probe.json'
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
const PORT = Number(process.env.CDP_PORT || 9743)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const getJson = u => new Promise((res, rej) => {
  http.get(u, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)) } catch (e) { rej(e) } }) }).on('error', rej)
})

if (!fs.existsSync(FIXTURE)) { console.error('fixture missing:', FIXTURE); process.exit(1) }

fs.mkdirSync(OUT, { recursive: true })
const PROFILE = profileDir('card-import')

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
await send('DOM.enable')
await send('Page.navigate', { url: SITE })
await sleep(3500)

// start from a clean library so the count is meaningful
await ev(`(async () => {
  const lib = window.__libraryStore.getState();
  const mine = (lib.worlds || []).filter(w => !w.builtin);
  for (const w of mine) { try { await lib.deleteWorld(w.id) } catch (e) {} }
  return 1;
})()`)

// go to the card wall (that is where the top import button lives)
await ev(`(() => { window.__navStore.getState().push({ name: 'library', intent: 'library' }); return 1 })()`)
await sleep(1200)

const before = await ev(`(() => {
  const lib = window.__libraryStore.getState();
  return { total: (lib.worlds || []).length, mine: (lib.worlds || []).filter(w => !w.builtin).length };
})()`)

// find the file input and hand it the fixture
const doc = await send('DOM.getDocument', { depth: -1 })
const q = await send('DOM.querySelector', {
  nodeId: doc.result.root.nodeId,
  selector: 'input[type="file"][multiple]',
})
if (!q.result?.nodeId) { console.error('file input not found'); failures++ }
await send('DOM.setFileInputFiles', { files: [FIXTURE], nodeId: q.result.nodeId })

await sleep(2500)

const after = await ev(`(() => {
  const lib = window.__libraryStore.getState();
  const mine = (lib.worlds || []).filter(w => !w.builtin);
  const t = document.body.textContent || '';
  return {
    total: (lib.worlds || []).length,
    mine: mine.length,
    titles: mine.map(w => w.title),
    loreCounts: mine.map(w => (w.lores || []).length),
    toast: (document.body.textContent.match(/已导入[^。]*。/) || [''])[0],
    sawOldError: t.includes('没有识别到世界卡'),
  };
})()`)

ok('library count grew by one', (after?.total ?? 0) === (before?.total ?? 0) + 1,
  `${before?.total} -> ${after?.total}`)
ok('imported as a world card, not rejected', after?.mine === (before?.mine ?? 0) + 1,
  JSON.stringify(after?.titles))
ok('lore entries came through', (after?.loreCounts?.[0] ?? 0) >= 3, 'lores=' + after?.loreCounts)
ok('the old "没有识别到世界卡" error is gone', after?.sawOldError === false)

// screenshot: the toast + the new card
try {
  await ev(`(() => {
    /*
      先给一个假 key 再关弹窗。没有 key 时 ApiKeyModal 会自己重新打开
      （needsKey 为真），截图永远只能拍到设置页。
    */
    try {
      window.__uiStore.getState().setLlm({ apiKey: 'sk-probe-only' });
      window.__uiStore.getState().setApiKeyModalOpen(false);
      // 首次访问会 800ms 后自动弹新手引导，同样会盖住截图
      try { localStorage.setItem('hasSeenTutorial', '1') } catch (e) {}
      window.__uiStore.getState().setShowTutorial?.(false);
    } catch (e) {}
    window.scrollTo(0, 0);
    return 1;
  })()`)
  await sleep(900)
  await send('Emulation.setDeviceMetricsOverride', { width: 430, height: 932, deviceScaleFactor: 2, mobile: true })
  await sleep(300)
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  const data = shot?.result?.data
  if (data) {
    const file = path.join(OUT, 'card-import.png')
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
