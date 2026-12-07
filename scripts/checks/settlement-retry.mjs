import './_ws-shim.mjs'
/*
 * Settlement retry walkthrough (2026-12).
 *
 * Regression for two reported bugs, both about "the button isn't there":
 *
 *   1. 「重新生成和结算都消失了」— the render guard was `history.length > 1`,
 *      which is false right after the first act (one assistant message).
 *      The first act is also when settlement fails most often.
 *   2. The buttons were `absolute -top-10` inside a container that collapses
 *      to zero height when there are no options — so they drifted off-screen.
 *
 * So this drives a real first act that ends in a结算 failure and asserts both
 * buttons are actually hit-testable (not just present in the DOM).
 *
 * Fake upstream: a local server that answers narrative requests fine and
 * answers the settlement request (jsonMode) with unparseable text.
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { outDir, profileDir } from './_browser.mjs'

const SITE = process.env.SITE || 'http://localhost:5199/'
const OUT = outDir()

/* ── 假服务商 ── */
const FAKE_PORT = 9791
const fake = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', '*')
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS')
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
  if (req.url?.endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'test-model' }] }))
    return
  }
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    let parsed = {}
    try { parsed = JSON.parse(body) } catch { /* 不是 JSON 就当叙事 */ }
    const isSettlement = !!parsed?.response_format || parsed?.response_format?.type === 'json_object'

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'fake', object: 'chat.completion', model: 'test-model',
      choices: [{
        index: 0,
        /*
          结算故意回一段不是 JSON 的东西 —— 触发"正文写好了但结算没解析出来"。
          叙事回一段正常正文，长度够长，免得被判成截断。
        */
        message: {
          role: 'assistant',
          content: isSettlement
            ? '抱歉，我没办法把这一轮整理成结构化数据。这里的雾很大，骑兵之间僵持着，什么都没有改变。'
            : '第一幕：他在断角狮鹫旅店的窗边醒来，窗外一颗发光水母正缓缓飘过屋顶。'.repeat(6),
        },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    }))
  })
})
await new Promise(r => fake.listen(FAKE_PORT, '127.0.0.1', r))

const EDGE = (() => {
  const cands = [
    process.env.EDGE_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean)
  for (const c of cands) { try { if (fs.existsSync(c)) return c } catch { /* next */ } }
  throw new Error('cannot find Edge; set EDGE_PATH')
})()
const PORT = Number(process.env.CDP_PORT || 9747)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const getJson = u => new Promise((res, rej) => {
  http.get(u, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)) } catch (e) { rej(e) } }) }).on('error', rej)
})

fs.mkdirSync(OUT, { recursive: true })
const PROFILE = profileDir('settlement-retry')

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

// 配好假上游 + 一局"刚开局"的状态
const seeded = await ev(`(async () => {
  localStorage.setItem('hasSeenTutorial', '1');
  window.__uiStore.getState().setLlm({
    provider: 'custom',
    baseUrl: 'http://127.0.0.1:${FAKE_PORT}/v1',
    apiKey: 'test',
    narrativeModel: 'test-model',
    analysisModel: 'test-model',
    summaryModel: '',
    streamMode: 'off',      // 假服务商只实现非流式，简化
    autoRetry: false,
    unlimitedWait: true,
    showReasoning: false,
  });
  window.__uiStore.getState().setApiKeyModalOpen(false);
  window.__uiStore.getState().setShowTutorial?.(false);

  window.__sessionStore.setState({
    world: {
      id: 'w1', title: '阿尔比恩边境', tagline: '',
      worldLore: '边陲小镇。', rules: '',
      attributes: [], resources: [], backgrounds: [], attributePoints: 0,
      items: [], lores: [], characters: [],
      story: { atmosphere: '潮湿', mainQuest: '', enableStages: false, stages: [],
        enableChoices: true, urgencyAfterTurns: 0, openerSlot: '', openingSeeds: {} },
      narrative: { pov: 'third', tense: 'present', replyLength: 1800, customStyle: '' },
      enableMechanics: false, avatarStyle: 'ink', avatarTone: '#000',
      createdAt: 0, updatedAt: 0, builtin: true,
    },
    player: { name: '测试者', gender: '男', age: '三十', appearance: '', personality: '', background: '', extra: '' },
    activeCharacterIds: [],
    backgroundChoices: {},
    backgroundCustom: {},
  });
  window.__gameStore.getState().startGame();
  window.__gameStore.setState({ isGameStarted: true });
  return { ok: true };
})()`)
if (seeded?.__threw) { console.log('seed threw:', seeded.__threw); failures++ }
await sleep(1500)

/*
  dev 下 <StrictMode> 会把「history 为空就自动开演」那个 effect 跑两遍，
  所以这里不点按钮，等它自己跑完。断言也只要求"至少一条 assistant"。
*/
await new Promise(r => setTimeout(r, 1000))

// 等叙事 + 结算跑完（假服务商是即时的）
await sleep(6000)

const state = await ev(`(() => {
  const t = document.body.textContent || '';
  const btns = [...document.querySelectorAll('button')];
  const find = (label) => btns.find(b => (b.textContent || '').trim() === label);
  /** 真的能点到才算数：rect 有面积、且在视口里 */
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight + 1;
  };
  const retrySettlement = find('只重试结算');
  const regenerate = find('重新生成');
  return {
    historyLen: window.__gameStore.getState().history.length,
    assistantCount: window.__gameStore.getState().history.filter(m => m.role === 'assistant').length,
    settlementError: t.includes('数据结算没解析出来'),
    hasRetrySettlement: !!retrySettlement,
    hasRegenerate: !!regenerate,
    retryVisible: visible(retrySettlement),
    regenerateVisible: visible(regenerate),
    errorSaysBelow: t.includes('点下面'),
    canRetryAttr: (document.querySelector('[data-turn-actions]') || {}).getAttribute ? document.querySelector('[data-turn-actions]').getAttribute('data-can-retry') : 'no-node',
    actionsNode: !!document.querySelector('[data-turn-actions]'),
  };
})()`)

ok('first act produced narrative', (state?.assistantCount ?? 0) >= 1,
  JSON.stringify({ history: state?.historyLen, assistant: state?.assistantCount }))
ok('settlement failure surfaced', state?.settlementError === true)
ok('「只重试结算」exists', state?.hasRetrySettlement === true, JSON.stringify({ actionsNode: state?.actionsNode, canRetry: state?.canRetryAttr }))
ok('「只重试结算」is on screen', state?.retryVisible === true, JSON.stringify({ vis: state?.retryVisible }))
ok('「重新生成」exists on the VERY FIRST act (the old guard hid it)', state?.hasRegenerate === true)
ok('「重新生成」is on screen', state?.regenerateVisible === true, JSON.stringify({ vis: state?.regenerateVisible }))
ok('error text points at the button that is actually there', state?.errorSaysBelow === true)

// 点一下「只重试结算」，正文必须一个字都不变；这次上游还是回非 JSON，所以会再失败
const retried = await ev(`(async () => {
  const before = window.__gameStore.getState().history.map(m => m.content).join('|');
  const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '只重试结算');
  if (!btn) return { error: 'button gone' };
  btn.click();
  await new Promise(r => setTimeout(r, 5000));
  const after = window.__gameStore.getState().history.map(m => m.content).join('|');
  return {
    unchanged: before === after,
    historyLen: window.__gameStore.getState().history.length,
    stillHasRetry: [...document.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '只重试结算'),
    saysNotSucceeded: (document.body.textContent || '').includes('没成功'),
  };
})()`)
ok('retry-settlement leaves the narrative untouched', retried?.unchanged === true,
  JSON.stringify({ len: retried?.historyLen }))
ok('failed retry keeps the button available (so you can try again)', retried?.stillHasRetry === true)
ok('failed retry says 正文没受影响', retried?.saysNotSucceeded === true)

try {
  await send('Emulation.setDeviceMetricsOverride', { width: 430, height: 932, deviceScaleFactor: 2, mobile: true })
  await sleep(400)
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  const data = shot?.result?.data
  if (data) {
    const file = path.join(OUT, 'settlement-retry.png')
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
fake.close()
process.exit(failures === 0 ? 0 : 1)
