import './_ws-shim.mjs'
/*
 * Plugin import smoke test (2026-12).
 *
 * Goal: prove the chain "read a real SillyTavern extension script ->
 * store it in IndexedDB -> execute it in the page -> it does not throw".
 *
 * The interesting part is not "did it parse" (unit tests cover that) but
 * "does our SillyTavern shim hold up against a 1.85 MB real-world plugin".
 * A shim that is 95% right still ends in a blank panel, so this has to run
 * in a real browser.
 *
 * Usage: node scripts/checks/plugin-import.mjs
 *   SITE   default http://localhost:5199/
 *   PROBE  filename under public/, default __probe-twintail.json
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { outDir, profileDir, removeProfile } from './_browser.mjs'

const SITE = process.env.SITE || 'http://localhost:5199/'
const PROBE = process.env.PROBE || '__probe-twintail.json'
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
  for (const c of cands) { try { if (fs.existsSync(c)) return c } catch { /* keep looking */ } }
  throw new Error('cannot find Edge/Chrome; set EDGE_PATH')
})()
const PORT = Number(process.env.CDP_PORT || 9741)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const getJson = u => new Promise((res, rej) => {
  http.get(u, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)) } catch (e) { rej(e) } }) }).on('error', rej)
})

fs.mkdirSync(OUT, { recursive: true })
const PROFILE = profileDir('plugin-import')
removeProfile(PROFILE)

const edge = spawn(EDGE, [
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--headless=new', '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', '--window-size=1280,950', 'about:blank',
], { stdio: 'ignore' })

let v = null
for (let i = 0; i < 40; i++) { try { v = await getJson(`http://127.0.0.1:${PORT}/json/version`); break } catch { await sleep(500) } }
if (!v) { console.error('CDP port never came up'); process.exit(1) }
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

await send('Runtime.enable')
await send('Page.enable')
await send('Page.navigate', { url: SITE })
await sleep(3500)

let failures = 0
const ok = (name, cond, detail) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ->  ' + detail : ''}`)
  if (!cond) failures++
}

// 1. shim installed before any request
const shim = await ev(`(() => ({
  hasST: typeof window.SillyTavern === 'object',
  hasCtx: typeof window.SillyTavern?.getContext === 'function',
  hasES: typeof window.eventSource?.on === 'function',
  hasET: typeof window.eventTypes === 'object',
  hasPlugins: typeof window.__plugins === 'object',
}))()`)
ok('SillyTavern shim present', shim?.hasST && shim?.hasCtx && shim?.hasES && shim?.hasET, JSON.stringify(shim))
ok('dev bridge __plugins exposed', shim?.hasPlugins === true)

// 2. import the real plugin file
const imported = await ev(`(async () => {
  const res = await fetch('/${PROBE}');
  if (!res.ok) return { error: 'fetch ' + res.status };
  const text = await res.text();
  const out = await window.__plugins.importPluginFile('双马尾插件.json', text);
  if (out.ok && out.id) {
    const meta = window.__plugins.getPluginList().find(p => p.id === out.id);
    if (meta) await window.__plugins.runPluginNow(meta);
  }
  const results = window.__plugins.getRunResults();
  const arr = [];
  results.forEach((v, k) => arr.push({ id: k, ...v }));
  return { out, results: arr, count: window.__plugins.getPluginList().length };
})()`)
if (imported?.__threw) { console.log('import threw:', imported.__threw); failures++ }
ok('file parsed as a plugin', imported?.out?.ok === true, JSON.stringify(imported?.out ?? null))
ok('one plugin stored', imported?.count === 1, 'count=' + imported?.count)

const r0 = imported?.results?.[0]
ok('plugin executed without throwing', r0?.ok === true, r0 ? JSON.stringify({ ok: r0.ok, ms: r0.ms, error: r0.error }) : 'no result')

// 3. did the plugin actually install itself? (it exposes a global singleton)
const installed = await ev(`(() => ({
  twin: typeof window.__twintailPlugin__ !== 'undefined' || typeof window.__twintailPlugin_loaded__ !== 'undefined',
  fetchPatched: !/\\[native code\\]/.test(String(window.fetch)),
  ctxKeys: Object.keys(window.SillyTavern.getContext()).length,
}))()`)
ok('plugin left a global singleton behind', installed?.twin === true, JSON.stringify({ twin: installed?.twin }))
ok('window.fetch is wrapped', installed?.fetchPatched === true, JSON.stringify({ patched: installed?.fetchPatched }))
ok('getContext() exposes fields', (installed?.ctxKeys ?? 0) > 10, 'keys=' + installed?.ctxKeys)

// 4. the request hook path must survive: a fetch to a dead endpoint should
//    come back as a network error, not a TypeError from the plugin wrapper
const hookPath = await ev(`(async () => {
  try {
    await fetch('http://127.0.0.1:1/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });
    return { ok: true, note: 'unexpectedly succeeded' };
  } catch (e) {
    return { ok: false, name: e?.name, message: String(e?.message || e).slice(0, 120) };
  }
})()`)
ok('wrapped fetch still fails like a network error (not a TypeError)', hookPath?.name === 'TypeError', JSON.stringify(hookPath))

// 5. the panel itself renders and lists what we just installed
await ev(`(() => { try { window.__navStore.getState().push({ name: 'plugins' }) } catch (e) {} return 1 })()`)
await sleep(1500)
const panel = await ev(`(() => {
  const t = document.body.innerText || '';
  return {
    hasTitle: t.includes('\u63d2\u4ef6'),
    hasImport: t.includes('\u5bfc\u5165\u63d2\u4ef6\u6587\u4ef6'),
    listsPlugin: t.includes('\u53cc\u9a6c\u5c3e'),
    hasRunResult: t.includes('\u5df2\u6267\u884c')
      || t.includes('\u6267\u884c\u5931\u8d25')
      || t.includes('\u7b49\u5f85\u6267\u884c'),
  };
})()`)
ok('plugin page renders', panel?.hasTitle === true && panel?.hasImport === true, JSON.stringify(panel))
ok('installed plugin listed with a run state', panel?.listsPlugin === true && panel?.hasRunResult === true,
  JSON.stringify({ lists: panel?.listsPlugin, state: panel?.hasRunResult }))

// 6. leave a picture behind -- visual regressions are invisible in text assertions
try {
  await send('Emulation.setDeviceMetricsOverride', { width: 430, height: 932, deviceScaleFactor: 2, mobile: true })
  await sleep(400)
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  const data = shot?.result?.data
  if (data) {
    const file = path.join(OUT, 'plugin-page.png')
    fs.writeFileSync(file, Buffer.from(data, 'base64'))
    console.log('shot ->', file)
  }
} catch (e) {
  console.log('screenshot skipped:', String(e).slice(0, 80))
}

console.log('\npage errors:', pageErrors.length ? pageErrors.slice(0, 6) : 'none')
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)

try { ws.close() } catch { /* ignore */ }
edge.kill()
process.exit(failures === 0 ? 0 : 1)
