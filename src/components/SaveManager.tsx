import { useEffect, useRef, useState } from 'react'
import {
  Download, Upload, HardDrive, AlertTriangle, Check, X, Layers,
  RefreshCw, Copy, Pencil, Trash2, CornerDownRight,
} from 'lucide-react'
import {
  exportSave, importSaveFile, measureUsage, canStillWrite, type UsageInfo,
} from '@/utils/saveFile'
import {
  deleteSlot, duplicateSlot, getActiveSlotId, getSlotList,
  humanBytes, loadSlotList, relativeTime, renameSlot, saveCurrentToSlot,
  setActiveSlotId, subscribeSlots, switchToSlot, type SlotSummary,
} from '@/utils/saveSlots'

/**
 * 存档管理：多槽切换 / 导出 / 导入 / 容量警告。
 *
 * ## 为什么槽要摆在最上面
 *
 * 这个面板原本只有导出和导入。玩家真正每天要做的事不是"备份到文件"，
 * 而是"换一个局接着玩" —— 后者是日常，前者是保险。
 * 日常动作埋在一堆保险按钮下面，等于没有。
 *
 * ## 关于"切换会丢档吗"
 *
 * 不会。`switchToSlot` 的第一件事是**把当前进度写回它自己的槽**，
 * 写不进去就取消整个切换。所以切换的语义是"放下这一局、拿起那一局"，
 * 不是"覆盖"。
 *
 * 只有一处需要玩家明白：切走之后，**没保存到槽里的进度就停在那一刻**。
 * 回到那个槽会从最后保存的点继续。所以界面上每次切走都顺手存一次。
 *
 * ## compact
 *
 * 局内（暂停菜单）用 compact：只留一句"当前槽"，不给切换 ——
 * 游戏中途换局是要 reload 的，那件事该在标题界面做。
 */
export function SaveManager({ compact = false }: { compact?: boolean }) {
  const [usage, setUsage] = useState<UsageInfo | null>(null)
  const [writable, setWritable] = useState(true)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const [slots, setSlots] = useState<SlotSummary[]>(getSlotList)
  const [active, setActive] = useState<string | null>(getActiveSlotId)
  const [busy, setBusy] = useState(false)
  const [renaming, setRenaming] = useState<{ id: string; value: string } | null>(null)
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null)
  const [confirmDel, setConfirmDel] = useState<string | null>(null)

  /*
    ── 覆盖类操作的二次确认（2026-12）──

    玩家原话：「覆盖存档这里的按键容易误触」。

    原来的「保存当前进度」「保存到当前槽」点一下就直接覆盖 —— 而它们
    紧挨着「重命名」「复制」，手机上一滑就点中。丢的是几分钟到几小时的进度，
    代价不对等。

    做法不是弹窗（弹窗在手机上更好误触），是**同一个按钮点两次**：

      第一次 → 变成「覆盖？」+ 琥珀描边
      2.6 秒内不再点 → 自己复位

    好处是它不遮挡、不移动位置，第二次点击落点和第一次完全一样。
    弹窗会把手感打断，而且「确定」按钮往往就在取消按钮旁边。

    删除本来就有两步（confirmDel），这里只是让保存也走同一条规矩。
  */
  const [armed, setArmed] = useState<string | null>(null)
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(null), 2600)
    return () => clearTimeout(t)
  }, [armed])

  const refresh = () => {
    setUsage(measureUsage())
    setWritable(canStillWrite())
  }

  useEffect(() => {
    refresh()
    void loadSlotList().then(setSlots)
    return subscribeSlots(() => {
      setSlots(getSlotList())
      setActive(getActiveSlotId())
    })
  }, [])

  const handleExport = async () => {
    try {
      const { bytes, filename } = await exportSave()
      setMsg({ kind: 'ok', text: `已导出 ${filename}（${Math.round(bytes / 1024)} KB）` })
    } catch (e) {
      setMsg({ kind: 'err', text: `导出失败：${(e as Error)?.message || e}` })
    }
  }

  const handleImport = async (file: File | undefined) => {
    if (!file) return
    const r = await importSaveFile(file)
    if (!r.ok) {
      setMsg({ kind: 'err', text: r.error || '导入失败' })
      return
    }
    setMsg({ kind: 'ok', text: '导入成功，正在重新载入…' + (r.note || '') })
    setTimeout(() => window.location.reload(), 900)
  }

  const danger = !writable || usage?.dangerous
  const warn = !danger && usage?.nearLimit
  const activeSlot = slots.find(s => s.id === active) || null

  /* ── 槽操作 ── */

  async function doSaveTo(id: string | null, name?: string) {
    setBusy(true)
    try {
      const sum = await saveCurrentToSlot(id, name)
      setActiveSlotId(sum.id)
      setSlots(getSlotList())
      setActive(sum.id)
      setMsg({ kind: 'ok', text: id ? '已保存到当前存档槽' : `已新建存档槽「${sum.name}」` })
    } catch (e) {
      setMsg({ kind: 'err', text: `保存失败：${(e as Error)?.message || e}` })
    } finally {
      setBusy(false)
      refresh()
    }
  }

  async function doSwitch(id: string) {
    setPendingSwitch(null)
    setBusy(true)
    const r = await switchToSlot(id)
    if (!r.ok) {
      setMsg({ kind: 'err', text: r.error || '切换失败' })
      setBusy(false)
      return
    }
    setMsg({ kind: 'ok', text: '正在切换，马上重新载入…' })
    // 各 store 的内存状态是旧的，必须重载才一致 —— 和导入存档同一个道理
    setTimeout(() => window.location.reload(), 700)
  }

  async function doDuplicate(id: string) {
    setBusy(true)
    try {
      const sum = await duplicateSlot(id)
      setSlots(getSlotList())
      setMsg(sum
        ? { kind: 'ok', text: `已复制为「${sum.name}」` }
        : { kind: 'err', text: '复制失败：读不出这个存档' })
    } finally {
      setBusy(false)
    }
  }

  async function doDelete(id: string) {
    setConfirmDel(null)
    setBusy(true)
    try {
      await deleteSlot(id)
      setSlots(getSlotList())
      setActive(getActiveSlotId())
      setMsg({ kind: 'ok', text: '已删除。当前进度还在，只是不在任何槽里了。' })
    } finally {
      setBusy(false)
      refresh()
    }
  }

  /* ── 局内（compact）：只报告当前槽，不给切换 ── */
  if (compact) {
    /*
      ⚠️ 判断"有没有当前槽"用 `active`（localStorage 里的记号），
      不用 `activeSlot`（从索引里查出来的对象）。

      首帧时索引可能还没从 IndexedDB 读回来，`activeSlot` 是 null ——
      这时候如果用 `activeSlot` 判断，按钮会显示成「存进新槽」，
      点一下就在已有槽之外又建了一个。id 其实一直都在。
    */
    const hasActiveSlot = !!active
    const saveKey = `compact-save-${active ?? 'new'}`
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-1.5 text-[10px] text-text-muted">
          <Layers size={10} />
          {activeSlot
            ? <>存档槽：<span className="text-text-secondary truncate">{activeSlot.name}</span></>
            : hasActiveSlot ? <>存档槽：<span className="text-text-secondary">载入中…</span></> : <>未归入存档槽</>}
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => {
              // 有槽 → 二次确认后覆盖；没槽 → 直接新建（不会覆盖任何东西）
              if (!hasActiveSlot) { void doSaveTo(null); return }
              if (armed === saveKey) { setArmed(null); void doSaveTo(active) }
              else setArmed(saveKey)
            }}
            disabled={busy}
            className={`flex items-center gap-1.5 px-2.5 py-1 text-[10px] rounded border disabled:opacity-50 ${armed === saveKey
              ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
              : 'border-text-muted/40 hover:border-accent-lantern/50 hover:text-accent-lantern'}`}
          >
            <RefreshCw size={10} /> {armed === saveKey ? '覆盖？' : hasActiveSlot ? '存到槽里' : '存进新槽'}
          </button>
          <button
            onClick={() => { void doSaveTo(null) }}
            disabled={busy}
            className="flex items-center gap-1.5 px-2.5 py-1 text-[10px] border border-text-muted/40 rounded hover:border-accent-lantern/50 hover:text-accent-lantern disabled:opacity-50"
          >
            <Copy size={10} /> 另存为新槽
          </button>
        </div>
        {msg && (
          <div className={`flex items-start gap-1 text-[10px] leading-relaxed ${msg.kind === 'ok' ? 'text-emerald-400' : 'text-red-400'}`}>
            {msg.kind === 'ok' ? <Check size={10} className="mt-0.5 shrink-0" /> : <X size={10} className="mt-0.5 shrink-0" />}
            <span>{msg.text}</span>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="p-4 bg-surface/20 border border-text-muted/20 rounded space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-xs font-serif text-text-muted uppercase tracking-[0.2em]">存档</span>
        {usage && (
          <span className="text-[10px] text-text-muted font-mono flex items-center gap-1">
            <HardDrive size={10} /> {usage.human}
          </span>
        )}
      </div>

      {/* ── 档案馆（多槽）── */}
      <div className="space-y-2">
        <div className="flex items-center gap-1.5">
          <Layers size={11} className="text-text-muted" />
          <span className="text-[10px] text-text-muted">存档槽</span>
          <span className="text-[10px] text-text-muted/60 ml-auto">
            {slots.length} 个
            {/* 槽不在 localStorage 里，`measureUsage` 那条算不到它们 —— 单独报一次 */}
            {slots.length > 0 && ` · ${humanBytes(slots.reduce((n, s) => n + s.bytes, 0))}`}
          </span>
        </div>

        {slots.length === 0 && (
          <p className="text-[10px] text-text-muted/70 leading-relaxed">
            还没有存档槽。玩到一半点下面「另存为新槽」，就能在这里存下多个局来回切。
          </p>
        )}

        <div className="space-y-1">
          {slots.map(s => {
            const isActive = s.id === active
            return (
              <div
                key={s.id}
                className={`rounded border p-2 space-y-1 ${isActive
                  ? 'border-accent-lantern/40 bg-accent-lantern/[0.06]'
                  : 'border-text-muted/20 bg-black/20'}`}
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  {isActive && <CornerDownRight size={10} className="text-accent-lantern shrink-0" />}
                  {renaming?.id === s.id ? (
                    <input
                      autoFocus
                      value={renaming.value}
                      onChange={e => setRenaming({ id: s.id, value: e.target.value })}
                      onKeyDown={e => {
                        if (e.key === 'Enter') { void renameSlot(s.id, renaming.value).then(() => { setSlots(getSlotList()); setRenaming(null) }) }
                        if (e.key === 'Escape') setRenaming(null)
                      }}
                      onBlur={() => { void renameSlot(s.id, renaming.value).then(() => { setSlots(getSlotList()); setRenaming(null) }) }}
                      className="flex-1 min-w-0 bg-black/40 border border-text-muted/30 rounded px-1.5 py-0.5 text-[11px] text-text-primary outline-none focus:border-accent-lantern/50"
                    />
                  ) : (
                    <span className={`text-[11px] truncate ${isActive ? 'text-accent-lantern' : 'text-text-primary'}`}>
                      {s.name}
                    </span>
                  )}
                  {isActive && <span className="text-[9px] text-accent-lantern/70 shrink-0">当前</span>}
                </div>

                <div className="text-[9px] text-text-muted/80 flex flex-wrap gap-x-2 gap-y-0.5">
                  {s.worldTitle && <span>{s.worldTitle}</span>}
                  <span>{s.turns > 0 ? `${s.turns} 轮` : '未开局'}</span>
                  {s.archived > 0 && <span>+{s.archived} 条归档</span>}
                  <span>{humanBytes(s.bytes)}</span>
                  <span>{relativeTime(s.updatedAt)}</span>
                </div>

                <div className="flex items-center gap-1 flex-wrap">
                  {!isActive && (
                    pendingSwitch === s.id ? (
                      <>
                        <button
                          onClick={() => { void doSwitch(s.id) }}
                          className="text-[10px] px-2 py-0.5 rounded border border-accent-lantern/50 text-accent-lantern bg-accent-lantern/10"
                        >
                          确定切换（会重新载入）
                        </button>
                        <button
                          onClick={() => setPendingSwitch(null)}
                          className="text-[10px] px-2 py-0.5 rounded border border-text-muted/30 text-text-muted"
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        onClick={() => setPendingSwitch(s.id)}
                        disabled={busy}
                        className="text-[10px] px-2 py-0.5 rounded border border-text-muted/40 text-text-secondary hover:border-accent-lantern/50 hover:text-accent-lantern disabled:opacity-50"
                      >
                        切换到这里
                      </button>
                    )
                  )}
                  {isActive && (
                    <button
                      onClick={() => {
                        const key = `row-${s.id}`
                        if (armed === key) { setArmed(null); void doSaveTo(s.id) }
                        else setArmed(key)
                      }}
                      disabled={busy}
                      className={`text-[10px] px-2 py-0.5 rounded border disabled:opacity-50 ${armed === `row-${s.id}`
                        ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                        : 'border-text-muted/40 text-text-secondary hover:border-accent-lantern/50 hover:text-accent-lantern'}`}
                    >
                      {armed === `row-${s.id}` ? '覆盖当前？' : '保存当前进度'}
                    </button>
                  )}
                  <button
                    onClick={() => setRenaming({ id: s.id, value: s.name })}
                    className="p-1 rounded hover:bg-surface/50"
                    title="重命名"
                  >
                    <Pencil size={10} className="text-text-muted" />
                  </button>
                  <button
                    onClick={() => { void doDuplicate(s.id) }}
                    disabled={busy}
                    className="p-1 rounded hover:bg-surface/50 disabled:opacity-40"
                    title="复制一份"
                  >
                    <Copy size={10} className="text-text-muted" />
                  </button>
                  {confirmDel === s.id ? (
                    <button
                      onClick={() => { void doDelete(s.id) }}
                      className="text-[10px] px-1.5 py-0.5 rounded border border-red-500/50 text-red-300"
                    >
                      确认删除
                    </button>
                  ) : (
                    <button
                      onClick={() => setConfirmDel(s.id)}
                      className="p-1 rounded hover:bg-red-500/20"
                      title="删除"
                    >
                      <Trash2 size={10} className="text-red-400/60" />
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>

        <div className="flex flex-wrap gap-2 pt-1">
          <button
            onClick={() => {
              if (!active) { void doSaveTo(null); return }
              if (armed === 'footer') { setArmed(null); void doSaveTo(active) }
              else setArmed('footer')
            }}
            disabled={busy}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-[11px] rounded border disabled:opacity-40 ${armed === 'footer'
              ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
              : 'border-accent-lantern/40 bg-accent-lantern/10 text-accent-lantern hover:bg-accent-lantern/20'}`}
          >
            <RefreshCw size={11} /> {armed === 'footer' ? '覆盖当前槽？' : active ? '保存到当前槽' : '存进新槽'}
          </button>
          <button
            onClick={() => { void doSaveTo(null) }}
            disabled={busy}
            className="flex items-center gap-1.5 px-3 py-1.5 text-[11px] border border-text-muted/40 rounded hover:border-accent-lantern/50 hover:text-accent-lantern disabled:opacity-50"
          >
            <Copy size={11} /> 另存为新槽
          </button>
        </div>

        <p className="text-[10px] text-text-muted/70 leading-relaxed">
          切换存档会重新载入页面。切走之前会自动把当前进度写回它自己的槽 ——
          所以「换一局」不等于「覆盖」。
        </p>
      </div>

      {/* 容量警告：配额耗尽后写入会静默失败，必须显式告知 */}
      {danger && (
        <div className="flex items-start gap-2 p-2 bg-red-500/10 border border-red-500/30 rounded text-[10px] text-red-300 leading-relaxed">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span>
            <b>本机存储已满，存档可能已停止保存。</b>
            {usage && usage.perStore[0] && (
              <> 占用最大的是「{usage.perStore[0].key}」（{Math.round(usage.perStore[0].bytes / 1024)} KB）。</>
            )}
            <br />
            请立刻<button onClick={() => { void handleExport() }} className="underline hover:text-red-200">导出存档</button>备份，
            然后返回标题开始新游戏或清理旧数据。
          </span>
        </div>
      )}
      {warn && (
        <div className="flex items-start gap-2 p-2 bg-amber-500/10 border border-amber-500/25 rounded text-[10px] text-amber-300 leading-relaxed">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span>
            存档已接近浏览器上限（多数浏览器约 5 MB）。长局建议先导出备份，
            避免继续游玩时写入被拒绝而丢失进度。
          </span>
        </div>
      )}

      {/* ── 文件级备份 ── */}
      <div className="flex flex-wrap gap-2 pt-1 border-t border-text-muted/15">
        <button
          onClick={() => { void handleExport() }}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs border border-text-muted/40 rounded hover:border-accent-lantern/50 hover:text-accent-lantern transition-colors"
        >
          <Download size={12} /> 导出当前存档
        </button>
        <button
          onClick={() => fileRef.current?.click()}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs border border-text-muted/40 rounded hover:border-accent-lantern/50 hover:text-accent-lantern transition-colors"
        >
          <Upload size={12} /> 导入存档文件
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={e => { handleImport(e.target.files?.[0]); e.target.value = '' }}
        />
      </div>

      {msg && (
        <div className={`flex items-start gap-1.5 text-[10px] leading-relaxed ${msg.kind === 'ok' ? 'text-emerald-400' : 'text-red-400'}`}>
          {msg.kind === 'ok' ? <Check size={11} className="mt-0.5 shrink-0" /> : <X size={11} className="mt-0.5 shrink-0" />}
          <span>{msg.text}</span>
        </div>
      )}

      <p className="text-[10px] text-text-muted leading-relaxed">
        存档保存在本机浏览器里，不会上传到任何服务器。换设备或清理缓存前请先导出。
      </p>
    </div>
  )
}
