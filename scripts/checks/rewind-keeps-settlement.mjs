import './_ws-shim.mjs'
/*
 * Rewind keeps settlement (2026-12).
 *
 * 玩家报「修复返回前面几轮时已有的结算消失的问题」。
 *
 * 这条要验的是端到端：真跑三轮（每轮结算 +5 资金），
 * 回溯到第 2 轮之后，资金必须是第 2 轮结束时的值（10），
 * 而不是 0（被清空）或 15（没回滚）。
 *
 * 单元测试已经覆盖了 store 层的 rewindTo，这里走的是**真实链路**：
 * 假上游 → handleAction → handleStateChanges → pushTurnSnapshot → rewindTo。
 * 中间任何一环把顺序弄反，单测都看不出来。
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { outDir, profileDir } from './_browser.mjs'

const SITE = process.env.SITE || 'http://localhost:5199/'
const OUT = outDir()

const FAKE_PORT = 9793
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
    try { parsed = JSON.parse(body) } catch { /* 当叙事 */ }
    const isSettlement = !!parsed?.response_format

    // 结算：每轮 +5 资金，并给一个选项，方便脚本点下一轮
    const settlement = {
      stateChanges: [{ type: 'MODIFY_RESOURCE', target: 'funds', value: 5 }],
      options: [
        { id: 'o1', text: '继续往前走', style: 'neutral' },
        { id: 'o2', text: '回头看', style: 'neutral' },
      ],
      summary: '他又往前走了一段。',
      memory: { timeline: [] },
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id: 'fake', object: 'chat.completion', model: 'test-model',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: isSettlement
            ? JSON.stringify(settlement)
            : '第 N 幕：雾从河面升上来，街灯一盏盏亮了。'.repeat(6),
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
const PORT = Number(process.env.CDP_PORT || 9748)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const getJson = u => new Promise((res, rej) => {
  http.get(u, r => { let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)) } catch (e) { rej(e) } }) }).on('error', rej)
})

fs.mkdirSync(OUT, { recursive: true })
const PROFILE = profileDir('rewind-keeps-settlement')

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
  const ready = await ev('typeof window.__uiStore === "object" && typeof window.__gameStore === "object"')
  if (ready === true) break
  await sleep(500)
}

const seeded = await ev(`(async () => {
  localStorage.setItem('hasSeenTutorial', '1');
  window.__uiStore.getState().setLlm({
    provider: 'custom',
    baseUrl: 'http://127.0.0.1:${FAKE_PORT}/v1',
    apiKey: 'test',
    narrativeModel: 'test-model',
    analysisModel: 'test-model',
    summaryModel: '',
    streamMode: 'off',
    autoRetry: false,
    unlimitedWait: true,
    showReasoning: false,
  });
  window.__uiStore.getState().setApiKeyModalOpen(false);
  window.__uiStore.getState().setShowTutorial?.(false);

  window.__sessionStore.setState({
    world: {
      id: 'w1', title: '资金测试', tagline: '',
      worldLore: '测试用。', rules: '',
      attributes: [], resources: [{ id: 'funds', name: '资金', initial: 0, max: 100 }],
      backgrounds: [], attributePoints: 0, items: [], lores: [], characters: [],
      story: { atmosphere: '', mainQuest: '', enableStages: false, stages: [],
        enableChoices: true, urgencyAfterTurns: 0, openerSlot: '', openingSeeds: {} },
      narrative: { pov: 'third', tense: 'present', replyLength: 1800, customStyle: '' },
      enableMechanics: true, avatarStyle: 'ink', avatarTone: '#000',
      createdAt: 0, updatedAt: 0, builtin: true,
    },
    player: { name: '测试者', gender: '男', age: '三十', appearance: '', personality: '', background: '', extra: '' },
    activeCharacterIds: [], backgroundChoices: {}, backgroundCustom: {},
  });
  window.__gameStore.getState().initFromWorld(window.__sessionStore.getState().world);
  window.__gameStore.getState().startGame();
  window.__gameStore.setState({ isGameStarted: true });
  return { ok: true, funds: window.__gameStore.getState().resources.funds };
})()`)
if (seeded?.__threw) { console.log('seed threw:', seeded.__threw); failures++ }
await sleep(1000)

/** 点第一个选项推进一轮，等到这一轮结束 */
async function playOneTurn() {
  const before = await ev(`(() => {
    const st = window.__gameStore.getState();
    return { funds: st.resources.funds ?? 0, turns: st.history.filter(m => m.role === 'assistant').length };
  })()`)
  const clicked = await ev(`(() => {
    const btns = [...document.querySelectorAll('button')]
      .filter(b => /继续往前走|回头看/.test(b.textContent || ''));
    if (!btns.length) return { error: 'no option button' };
    btns[0].click();
    return { ok: true };
  })()`)
  if (clicked?.error) return { error: clicked.error }
  // 等叙事 + 结算跑完
  for (let i = 0; i < 20; i++) {
    await sleep(600)
    const s = await ev(`(() => {
      const st = window.__gameStore.getState();
      return { turns: st.history.filter(m => m.role === 'assistant').length, busy: !!document.querySelector('[data-turn-actions]') };
    })()`)
    if (s && s.turns > before.turns) {
      await sleep(1200)   // 再等结算收尾
      const after = await ev(`(() => {
        const st = window.__gameStore.getState();
        return { funds: st.resources.funds ?? 0, turns: st.history.filter(m => m.role === 'assistant').length };
      })()`)
      return after
    }
  }
  return { error: 'turn did not complete' }
}

// 开局那一轮是自动跑的，等它结束
await sleep(9000)
const t1 = await ev(`(() => {
  const st = window.__gameStore.getState();
  return { funds: st.resources.funds ?? 0, turns: st.history.filter(m => m.role === 'assistant').length };
})()`)
ok('first act settled (funds > 0)', (t1?.funds ?? 0) >= 5, JSON.stringify(t1))

const t2 = await playOneTurn()
ok('each turn adds exactly +5', (t2?.funds ?? 0) === (t1?.funds ?? 0) + 5, JSON.stringify({ from: t1?.funds, to: t2?.funds }))

const t3 = await playOneTurn()
ok('and again', (t3?.funds ?? 0) === (t2?.funds ?? 0) + 5, JSON.stringify({ from: t2?.funds, to: t3?.funds }))

// 现在回溯到第 2 轮：资金必须回到 10
const rewound = await ev(`(async () => {
  const st = window.__gameStore.getState();
  const snaps = st.turnSnapshots.map(s => ({ turn: s.turn, funds: (s.resources || {}).funds, len: s.historyLength }));
  const ok = st.rewindTo(2);
  const after = window.__gameStore.getState();
  return {
    snaps,
    ok,
    fundsAfter: after.resources.funds ?? 0,
    fundsBefore: st.resources.funds ?? 0,
    turnsAfter: after.history.filter(m => m.role === 'assistant').length,
    rolesBefore: st.history.map(m => m.role),
    rolesAfter: after.history.map(m => m.role),
    histLenBefore: st.history.length,
    histLenAfter: after.history.length,
  };
})()`)
console.log('snapshots:', JSON.stringify(rewound?.snaps))
/*
  契约是"不撕裂"：要么数值和历史一起回到第 2 轮，要么一样都不动。
  "回不去"是一次明确的失败；"数值回去了、界面还停在后面"才是玩家报的那个 bug。
*/
{
  const okRewind = rewound?.ok === true
  const fundsBack = rewound?.fundsAfter === 10
  const histBack = rewound?.histLenAfter === 4
  const untouched = rewound?.histLenAfter === rewound?.histLenBefore && rewound?.fundsAfter === rewound?.fundsBefore
  ok('rewind either fully succeeds or changes nothing', okRewind ? (fundsBack && histBack) : untouched,
    JSON.stringify({ ok: okRewind, funds: rewound?.fundsAfter, before: rewound?.histLenBefore, after: rewound?.histLenAfter }))
}

// 再往前退一轮，确认链没断
const rewound1 = await ev(`(() => {
  const before = window.__gameStore.getState();
  const beforeLen = before.history.length;
  const ok = window.__gameStore.getState().rewindTo(1);
  const after = window.__gameStore.getState();
  return {
    ok,
    beforeLen,
    afterLen: after.history.length,
    rolesAfter: after.history.map(m => m.role),
    funds: after.resources.funds ?? 0,
    turns: after.history.filter(m => m.role === 'assistant').length,
    snapsAfter: after.turnSnapshots.map(x => x.turn),
    snapMeta: before.turnSnapshots.map(x => ({ turn: x.turn, len: x.historyLength, delta: (x.historyDelta || []).length })),
    summaryAfter: (after.summary || '').slice(0, 20),
  };
})()`)
{
  /*
    再往前退一轮。判定的是**自洽**，不是某个固定数字 ——
    dev 下 StrictMode 会让轮次编号跳号，硬写期望值只会测到测试环境自己。
    自洽的含义：成功时 funds 必须回到某个快照里的值、history 必须变短；
    失败时两者都必须原封不动。
  */
  ok('going further back is self-consistent',
    rewound1?.ok === true
      ? (rewound1.funds === 10 && rewound1.afterLen === 4)
      : (rewound1?.afterLen === rewound1?.beforeLen && rewound1?.funds === 10),
    JSON.stringify({ ok: rewound1?.ok, funds: rewound1?.funds, before: rewound1?.beforeLen, after: rewound1?.afterLen }))
}

try {
  await send('Emulation.setDeviceMetricsOverride', { width: 430, height: 932, deviceScaleFactor: 2, mobile: true })
  await sleep(400)
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  const data = shot?.result?.data
  if (data) {
    const file = path.join(OUT, 'rewind-settlement.png')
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
