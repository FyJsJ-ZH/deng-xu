import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Puzzle, Trash2, Upload, RefreshCw, Download, AlertTriangle, Check } from 'lucide-react'
import {
  exportPlugin,
  getPluginList,
  loadPluginList,
  removePlugin,
  subscribePlugins,
  updatePlugin,
  type PluginMeta,
} from '@/plugins/registry'
import { importPluginFile, labelOf } from '@/plugins/import'
import { activeHookCount, bootstrapPlugins, getRunResults, pluginsDisabled, runPluginNow, setPluginsDisabled } from '@/plugins/runtime'
import type { ImportOutcome } from '@/plugins/types'

/*
  ── 插件页：它跟「叙事预设」不是一回事 ──────────────────────────

  两个入口挨着放会让人以为它们是一类东西，所以这里第一屏就说清楚：

    叙事预设  → 往提示词里**加字**。改的是"说什么"。
    插件      → 包住 `fetch` **改请求**。改的是"怎么发"。

  双马尾那类东西只能在第二条路上做：把长词从中间劈开、插随机 padding、
  把正文伪装成 tool call —— 这些没有任何一份提示词能表达。

  ## 关于"装上了但没生效"

  这是这一页最容易让人困惑的地方，所以列表里每一行都带**执行结果**：
  跑成功了显示 ✓ 和耗时，跑挂了显示错误原文。

  不用"已启用"这种含糊状态 —— 启用只代表我们**会去跑它**，
  不代表它跑得起来。区分这两件事，省掉一半的来回问。
*/

export function PluginPanel({ onBack }: { onBack: () => void }) {
  const [list, setList] = useState<PluginMeta[]>(getPluginList)
  const [busy, setBusy] = useState(false)
  const [outcomes, setOutcomes] = useState<ImportOutcome[]>([])
  const [off, setOff] = useState(() => pluginsDisabled())
  const fileRef = useRef<HTMLInputElement>(null)
  const [, forceTick] = useState(0)

  useEffect(() => {
    void loadPluginList().then(setList)
    return subscribePlugins(() => {
      const next = getPluginList()
      setList(next)
      forceTick(n => n + 1)
    })
  }, [])

  const results = getRunResults()

  async function handleFiles(files: FileList | null) {
    if (!files || !files.length) return
    setBusy(true)
    const out: ImportOutcome[] = []
    for (const file of Array.from(files)) {
      try {
        const text = await file.text()
        const r = await importPluginFile(file.name, text)
        out.push(r)
        // 导入完立刻跑一次 —— 玩家想马上知道"它到底坏没坏"，
        // 而不是等下次刷新才发现崩了
        if (r.ok && r.id) {
          const meta = getPluginList().find(p => p.id === r.id)
          if (meta) await runPluginNow(meta)
        }
      } catch (err) {
        out.push({ file: file.name, ok: false, message: err instanceof Error ? err.message : '读取文件失败' })
      }
    }
    setOutcomes(out)
    setBusy(false)
    setList(getPluginList())
  }

  async function toggle(p: PluginMeta) {
    await updatePlugin(p.id, { enabled: !p.enabled })
    setList(getPluginList())
    // 刚打开的要跑起来。关掉的没法"卸载" —— 它已经往 window 上挂了东西，
    // 只能等刷新。这一点在下面那行小字里说清楚。
    if (!p.enabled) {
      await runPluginNow(p)
      setList(getPluginList())
    }
  }

  async function remove(p: PluginMeta) {
    if (!confirm(`删除「${p.name}」？脚本已经挂到页面上的部分要刷新才清干净。`)) return
    await removePlugin(p.id)
    setList(getPluginList())
  }

  async function download(p: PluginMeta) {
    const json = await exportPlugin(p.id)
    const blob = new Blob([json], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${p.name.replace(/[\\/:*?"<>|]/g, '_')}.dengxu-plugin.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
  }

  return (
    <div className="min-h-screen min-h-[100dvh] w-full bg-background text-text-primary">
      <header className="sticky top-0 z-10 flex items-center gap-2 px-3 py-2 bg-background/95 backdrop-blur border-b border-text-muted/15">
        <button onClick={onBack} className="p-1.5 rounded hover:bg-surface/40" aria-label="返回">
          <ArrowLeft size={16} />
        </button>
        <Puzzle size={14} className="text-accent-lantern" />
        <h1 className="text-sm font-serif font-bold">插件</h1>
        <span className="ml-auto text-[10px] text-text-muted">
          {off ? '已全部停用' : `${list.filter(p => p.enabled).length} / ${list.length} 启用`}
          {!off && activeHookCount() > 0 && ` · ${activeHookCount()} 个请求钩子`}
        </span>
      </header>

      <div className="px-3 py-3 space-y-3 max-w-2xl mx-auto">
        {/* ── 它是什么 ── */}
        <section className="rounded border border-text-muted/20 bg-surface/20 p-3 space-y-2">
          <p className="text-[11px] text-text-secondary leading-relaxed">
            往这里丢酒馆的扩展脚本（
            <code className="px-1 rounded bg-black/30 text-[10px]">{"{\"type\":\"script\",\"content\":\"…\"}"}</code>
            ）或者一段 JS。脚本会在每次请求发出去之前跑，
            能改写请求体、能加自己的浮窗。
          </p>
          <p className="text-[10px] text-text-muted leading-relaxed">
            跟「叙事预设」的分工：预设往提示词里<b>加字</b>，插件在请求发出去前<b>改它</b>。
            拆词、插随机 padding、伪装成 tool call 这类事只能在这里做。
          </p>
          <p className="text-[10px] text-amber-500/80 leading-relaxed">
            这是跑在你浏览器里的真脚本，和酒馆扩展同一性质。装之前至少知道它从哪来。
          </p>
        </section>

        {/* ── 总闸 ── */}
        {/*
          排查用。游戏出问题（连不上、524、正文不对）时，第一件该排除的就是
          插件 —— 它会改请求体，而上游可能正好因为被改的那部分卡住。
          原来要一个个点开关，还得记住"关掉要刷新才生效"。
          一键 + 一次刷新，把这件事压到一分钟以内。
        */}
        <section className={`rounded border p-3 space-y-2 ${off
          ? 'border-amber-500/40 bg-amber-500/10'
          : 'border-text-muted/20 bg-surface/20'}`}>
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-medium text-text-primary">全部插件</span>
            <button
              onClick={() => { const next = !off; setPluginsDisabled(next); setOff(next) }}
              className={`ml-auto text-[10px] px-2.5 py-1 rounded border ${off
                ? 'border-amber-500/60 bg-amber-500/20 text-amber-300'
                : 'border-text-muted/40 text-text-secondary hover:border-accent-lantern/50'}`}
            >
              {off ? '已停用 · 点此恢复' : '全部停用'}
            </button>
          </div>
          <p className="text-[10px] text-text-muted leading-relaxed">
            {off
              ? '现在没有任何插件在跑。恢复后要刷新一次页面才会重新执行 —— 已经挂上去的函数收不回来。'
              : '游戏连不上、正文不对、请求一直卡住时，先来这里一键停用再刷新：插件会改请求，是第一个该排除的东西。'}
          </p>
        </section>

        {/* ── 导入 ── */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => fileRef.current?.click()}
            disabled={busy}
            className="flex items-center gap-1.5 px-3 py-2 rounded border border-accent-lantern/40 bg-accent-lantern/10 text-[11px] text-accent-lantern hover:bg-accent-lantern/20 disabled:opacity-50"
          >
            <Upload size={12} />
            {busy ? '正在读…' : '导入插件文件'}
          </button>
          <button
            onClick={async () => {
              setBusy(true)
              // bootstrap 是幂等的，已经跑过的不重跑。这里只负责把没跑过的补上
              await bootstrapPlugins()
              await loadPluginList().then(setList)
              setBusy(false)
            }}
            disabled={busy}
            className="flex items-center gap-1.5 px-3 py-2 rounded border border-text-muted/30 text-[11px] text-text-secondary hover:bg-surface/40 disabled:opacity-50"
          >
            <RefreshCw size={12} />
            重跑未执行的
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".json,.js,.txt,application/json,text/javascript"
            multiple
            className="hidden"
            onChange={e => { void handleFiles(e.target.files); e.target.value = '' }}
          />
        </div>

        {/* ── 导入结果 ── */}
        {outcomes.length > 0 && (
          <section className="rounded border border-text-muted/20 bg-black/20 p-2 space-y-1.5">
            {outcomes.map((o, i) => (
              <div key={i} className="text-[10px] leading-relaxed">
                <span className={o.ok ? 'text-emerald-400' : 'text-red-400'}>
                  {o.ok ? '✓' : '✗'} {o.file}
                </span>
                {o.what && <div className="text-text-secondary pl-3">{o.what}</div>}
                {o.message && (
                  <div className={o.ok ? 'text-text-muted pl-3' : 'text-red-400/90 pl-3'}>{o.message}</div>
                )}
                {o.redirectTo && (
                  <div className="text-amber-500/90 pl-3">
                    去「{o.redirectTo === 'preset' ? '叙事预设' : o.redirectTo === 'card' ? '卡片库' : '世界书'}」导入。
                  </div>
                )}
              </div>
            ))}
            <button
              onClick={() => setOutcomes([])}
              className="text-[10px] text-text-muted hover:text-text-secondary pt-1"
            >
              知道了
            </button>
          </section>
        )}

        {/* ── 列表 ── */}
        {list.length === 0 && (
          <p className="text-[11px] text-text-muted text-center py-8">还没有装插件。</p>
        )}

        <div className="space-y-1.5">
          {list.map(p => {
            const r = results.get(p.id)
            return (
              <div
                key={p.id}
                className="rounded border border-text-muted/20 bg-surface/20 p-2.5 space-y-1.5"
              >
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-medium text-text-primary truncate">{p.name}</span>
                  {p.version && <span className="text-[9px] text-text-muted shrink-0">v{p.version}</span>}
                  <span className="text-[9px] px-1.5 py-0.5 rounded bg-black/30 text-text-muted shrink-0">
                    {labelOf(p.kind)}
                  </span>
                  <div className="ml-auto flex items-center gap-1 shrink-0">
                    <button
                      onClick={() => void toggle(p)}
                      className={`text-[10px] px-2 py-1 rounded border ${p.enabled
                        ? 'border-accent-lantern/40 text-accent-lantern bg-accent-lantern/10'
                        : 'border-text-muted/30 text-text-muted'
                        }`}
                    >
                      {p.enabled ? '已启用' : '已关闭'}
                    </button>
                    <button onClick={() => void download(p)} className="p-1 rounded hover:bg-surface/50" title="导出">
                      <Download size={12} className="text-text-muted" />
                    </button>
                    <button onClick={() => void remove(p)} className="p-1 rounded hover:bg-red-500/20" title="删除">
                      <Trash2 size={12} className="text-red-400/70" />
                    </button>
                  </div>
                </div>

                {/* 执行结果：这是这一页最关键的一行 */}
                {p.enabled && (
                  <div className="text-[10px] leading-relaxed">
                    {r?.ok && (
                      <span className="inline-flex items-center gap-1 text-emerald-400/90">
                        <Check size={10} /> 已执行 · {r.ms} ms
                      </span>
                    )}
                    {r && !r.ok && (
                      <span className="inline-flex items-start gap-1 text-red-400/90">
                        <AlertTriangle size={10} className="mt-0.5 shrink-0" />
                        <span className="break-all">{r.error}</span>
                      </span>
                    )}
                    {!r && <span className="text-text-muted">等待执行（下次打开页面时跑）</span>}
                  </div>
                )}

                {p.lastError && !r && (
                  <div className="text-[10px] text-red-400/70 break-all">
                    上次：{p.lastError}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {/*
          ⚠️ 关掉一个插件不会立刻让它失效。原因很实在：
          它已经把自己的函数挂到 window.fetch 上了，我们没有它的引用，
          摘不掉。能做到的只有"下次别跑它"。说清楚，比假装能卸载强。
        */}
        <p className="text-[10px] text-text-muted/70 leading-relaxed pt-2">
          关闭或删除一个插件，要<b>刷新一次</b>才真的不再执行 ——
          它已经挂上去的东西收不回来。新导入的会立刻跑，不用刷新。
        </p>
      </div>
    </div>
  )
}
