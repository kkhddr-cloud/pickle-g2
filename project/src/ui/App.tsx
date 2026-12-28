import {useEffect, useRef, useState, type ChangeEvent} from "react"
import type {AppState, DictateFilter, ScreenRows, ScrollSpeed, Settings} from "../shared/channels"
import {SCREEN_ROWS_LABEL, SCREEN_ROWS_VALUES} from "../shared/scroll"

const FILTER_OPTIONS: Array<{value: DictateFilter; label: string; example: string}> = [
  {value: "smart", label: "기록·감정·수정만 (자동)", example: '"3745 감정 임신" / "3745 수정 1624" / "3745 처치 피지" / "일정 내일 3시 치과" / "메모 우유 사기"'},
  {value: "trigger", label: '호출어 "기록/메모"', example: '"기록 3745 1624" / "메모 우유 사기" / "9104 임신 기록해줘"'},
  {value: "all", label: "🎙 전부 받아쓰기", example: '"오늘 날씨 좋네"도 그대로 저장'},
]

const SPEED_OPTIONS: Array<{value: ScrollSpeed; label: string}> = [
  {value: "slow", label: "느리게 4초"},
  {value: "normal", label: "보통 2.5초"},
  {value: "fast", label: "빠르게 1.5초"},
]

const SCREEN_OPTIONS: Array<{value: ScreenRows; label: string}> = SCREEN_ROWS_VALUES.map((v) => ({
  value: v,
  label: SCREEN_ROWS_LABEL[String(v)] || String(v),
}))

function filterInfo(f: DictateFilter): {value: DictateFilter; label: string; example: string} {
  return FILTER_OPTIONS.find((o) => o.value === f) || FILTER_OPTIONS[0]
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`
}

function formatTime(ts: number): string {
  if (!ts) return ""
  const d = new Date(ts)
  const now = new Date()
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (sameDay) return hm
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

/** v1.6.0 — is this farm record a 📅 일정 line (saved as "📅 [일정] …")? */
function isScheduleText(text: string): boolean {
  return text.indexOf("📅") === 0 || text.indexOf("[일정]") !== -1
}

type RecordBadge = {label: string; cls: string}

/** v1.6.0 — colored badge for one farm record row (감정 · 수정 · 처치 · 비육 · 분만 · 📅 일정). */
function recordBadgeOf(text: string): RecordBadge {
  if (isScheduleText(text)) return {label: "📅 일정", cls: "schedule"}
  if (/^===\s*.+\s*===$/.test(text.trim())) return {label: "🏠 농장", cls: "farm"}
  const t = text.replace(/\s+/g, "")
  if (t.indexOf("재감정") !== -1 || t.indexOf("감정") !== -1) return {label: "감정", cls: "exam"}
  if (t.indexOf("수정") !== -1) return {label: "수정", cls: "ai"}
  if (/(처치|피지|주사|사이더|지엔)/.test(t)) return {label: "처치", cls: "treat"}
  if (t.indexOf("비육") !== -1) return {label: "비육", cls: "fatten"}
  if (t.indexOf("분만") !== -1) return {label: "분만", cls: "calve"}
  if (t.indexOf("완료") !== -1 || t.indexOf("체크") !== -1) return {label: "✓ 체크", cls: "check"}
  return {label: "기록", cls: "record"}
}

export function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pasteTitle, setPasteTitle] = useState("")
  const [pasteText, setPasteText] = useState("")
  const [confirmClear, setConfirmClear] = useState(false)
  // v1.6.1 — 번호순 정렬 / 원래대로
  const hasOriginalOrder = Array.isArray(state?.originalOrder) && (state?.originalOrder?.length || 0) > 0
  const sortChecklist = (): void => {
    void run(mentra.request("sortChecklist", {}))
  }
  const restoreOrder = (): void => {
    void run(mentra.request("restoreOrder", {}))
  }
  const [confirmClearNotes, setConfirmClearNotes] = useState(false)
  const [confirmClearMemos, setConfirmClearMemos] = useState(false)
  const [confirmClearLookups, setConfirmClearLookups] = useState(false)
  const [recordTab, setRecordTab] = useState<"all" | "record" | "schedule">("all")
  const [newKeyword, setNewKeyword] = useState("")
  const [newApp, setNewApp] = useState("")
  const [showSettings, setShowSettings] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState("")
  const [dbPaste, setDbPaste] = useState("")
  const [lookupQuery, setLookupQuery] = useState("")
  const [confirmClearDb, setConfirmClearDb] = useState(false)
  const [docTitle, setDocTitle] = useState("")
  const [docText, setDocText] = useState("")
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showToast = (msg: string): void => {
    setToast(msg)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 1800)
  }

  const run = async (p: Promise<AppState>): Promise<void> => {
    try {
      setError(null)
      const next = await p
      setState(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  useEffect(() => {
    const off = mentra.on("state", (s) => {
      setState(s)
    })
    void run(mentra.request("getState", {}))
    return () => {
      off()
      if (toastTimer.current) clearTimeout(toastTimer.current)
    }
  }, [])

  if (!state) {
    return (
      <div className="app">
        <header className="topbar">
          <h1>피클 G2 체크리스트</h1>
        </header>
        <p className="muted center">불러오는 중…</p>
      </div>
    )
  }

  const s = state
  const items = s.items
  const notes = s.notes || []
  const memos = s.memos || []
  const lookupHistory = s.lookupHistory || []
  const total = items.length
  const done = items.filter((it) => it.done).length
  const pages = Math.max(1, s.pages || 1)
  const pageSize = Math.max(1, s.pageSize || 6)
  const pageStart = s.page * pageSize
  const pageEnd = pageStart + pageSize
  const canPrev = s.page > 0
  const canNext = s.page < pages - 1
  const notesPages = Math.max(1, s.notesPages || 1)
  const notesPage = Math.min(Math.max(0, s.notesPage || 0), notesPages - 1)
  const notesText = notes.map((n) => n.text).join("\n")
  // v1.6.0 — 🗒 메모 모음 ("메모 …" 명령 전용) · 📝 현장 기록 모음 (기록 · 📅 일정)
  const recentMemos = [...memos].reverse()
  const memosText = memos.map((m) => m.text).join("\n")
  const scheduleNotes = notes.filter((n) => isScheduleText(n.text))
  const farmRecords = notes.filter((n) => !isScheduleText(n.text))
  const tabNotes = recordTab === "schedule" ? scheduleNotes : recordTab === "record" ? farmRecords : notes
  // Newest dictated line first, so the phone list shows it without scrolling.
  const recentNotes = [...tabNotes].reverse()
  const curFilter = filterInfo(s.settings.dictateFilter)
  const dictateOn = s.settings.dictateEnabled !== false
  const dictateExample = curFilter.example
  // v1.3.0 — 한 화면 줄 수 · 음성 구독 진단
  const screenRows: ScreenRows = s.settings.screenRows || "auto"
  const voiceLang = s.settings.voiceLang === "auto" ? "auto" : "ko"
  const voiceDiag = s.voice || null
  const voiceStateLabel = !s.settings.voiceControl
    ? "음성 꺼짐"
    : voiceDiag?.subscribed
      ? `구독 중 · ${voiceDiag.mode === "ko-KR" ? "한국어 전용 ko-KR" : voiceDiag.mode === "auto" ? "자동 감지 on" : "연결 중"}`
      : `구독 실패${voiceDiag?.error ? ` (${voiceDiag.error})` : ""}`
  const voiceStateTone = !s.settings.voiceControl ? "off" : voiceDiag?.subscribed ? "ok" : "bad"
  const lastRecognized = voiceDiag?.lastText
    ? `"${voiceDiag.lastText.length > 28 ? `${voiceDiag.lastText.slice(0, 28)}…` : voiceDiag.lastText}" · ${formatTime(voiceDiag.lastAt || 0)}${voiceDiag.lastFinal === false ? " (듣는 중)" : ""}`
    : "아직 없음"

  const submitPaste = async (): Promise<void> => {
    const text = pasteText.trim()
    if (!text) return
    setPasteText("")
    try {
      setError(null)
      // setText already renders; ask for one more forced render so a stale or
      // blocked frame gets retried right when the user presses the button.
      await mentra.request("setText", {text, title: pasteTitle.trim()})
      const next = await mentra.request("rerender", {})
      setState(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const toggleVisible = async (): Promise<void> => {
    try {
      setError(null)
      await mentra.request("setVisible", {visible: !s.visible})
      const next = await mentra.request("rerender", {})
      setState(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const forceRerender = (): void => {
    void run(mentra.request("rerender", {}))
  }

  const displayDebug = s.displayDebug || "안경: 상태 확인 중"
  const badgeTone =
    displayDebug.indexOf("blocked") !== -1 || displayDebug.indexOf("오류") !== -1 || displayDebug.indexOf("실패") !== -1
      ? "bad"
      : displayDebug.indexOf("displayed") !== -1
        ? "ok"
        : displayDebug.indexOf("cleared") !== -1
          ? ""
          : "warn"

  const onClear = (): void => {
    if (!confirmClear) {
      setConfirmClear(true)
      setTimeout(() => setConfirmClear(false), 3000)
      return
    }
    setConfirmClear(false)
    void run(mentra.request("clearAll", {}))
  }

  const onClearNotes = (): void => {
    if (!confirmClearNotes) {
      setConfirmClearNotes(true)
      setTimeout(() => setConfirmClearNotes(false), 3000)
      return
    }
    setConfirmClearNotes(false)
    setEditingId(null)
    void run(mentra.request("clearNotes", {}))
  }

  // v1.6.0 — 🗒 메모 모음 · 🔍 조회 내역
  const onClearMemos = (): void => {
    if (!confirmClearMemos) {
      setConfirmClearMemos(true)
      setTimeout(() => setConfirmClearMemos(false), 3000)
      return
    }
    setConfirmClearMemos(false)
    setEditingId(null)
    void run(mentra.request("clearMemos", {})).then(() => showToast("메모 모두 비움"))
  }

  const onClearLookups = (): void => {
    if (!confirmClearLookups) {
      setConfirmClearLookups(true)
      setTimeout(() => setConfirmClearLookups(false), 3000)
      return
    }
    setConfirmClearLookups(false)
    void run(mentra.request("clearLookups", {})).then(() => showToast("조회 내역 비움"))
  }

  const copyMemos = async (): Promise<void> => {
    if (memos.length === 0) {
      showToast("메모가 없어요")
      return
    }
    try {
      const res = await mentra.request("copyMemos", {})
      if (res.ok) {
        showToast("메모 복사됨!")
        return
      }
      throw new Error(res.error || "copy failed")
    } catch {
      try {
        await navigator.clipboard.writeText(memosText)
        showToast("메모 복사됨!")
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        showToast("복사 실패")
      }
    }
  }

  const removeMemo = async (id: string): Promise<void> => {
    if (editingId === id) cancelEdit()
    await run(mentra.request("removeMemo", {id}))
  }

  const viewLookup = (id: string): void => {
    void run(mentra.request("viewLookup", {id}))
    showToast("안경에 이력 띄움")
  }

  const removeLookup = (id: string): void => {
    void run(mentra.request("removeLookup", {id}))
  }

  const copyLookup = async (id: string): Promise<void> => {
    const entry = lookupHistory.find((l) => l.id === id)
    const fallback = entry ? `🐂 ${entry.n}${entry.farm ? ` · ${entry.farm}` : ""}\n${entry.summary}`.trim() : ""
    try {
      const res = await mentra.request("copyLookup", {id})
      if (res.ok) {
        showToast("복사됨!")
        return
      }
      throw new Error(res.error || "copy failed")
    } catch {
      try {
        await navigator.clipboard.writeText(fallback)
        showToast("복사됨!")
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        showToast("복사 실패")
      }
    }
  }

  const copyAllLookups = async (): Promise<void> => {
    if (lookupHistory.length === 0) {
      showToast("조회 내역이 없어요")
      return
    }
    const fallback = lookupHistory
      .map((l) => `🐂 ${l.n}${l.farm ? ` · ${l.farm}` : ""}\n${l.summary}`.trim())
      .join("\n")
    try {
      const res = await mentra.request("copyLookups", {})
      if (res.ok) {
        showToast("조회 내역 복사됨!")
        return
      }
      throw new Error(res.error || "copy failed")
    } catch {
      try {
        await navigator.clipboard.writeText(fallback)
        showToast("조회 내역 복사됨!")
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        showToast("복사 실패")
      }
    }
  }

  const updateSettings = (patch: Partial<Settings>): void => {
    void run(mentra.request("setSettings", {settings: {...s.settings, ...patch}}))
  }

  const copyAll = async (): Promise<void> => {
    if (notes.length === 0) {
      showToast("받아쓴 내용이 없어요")
      return
    }
    try {
      const res = await mentra.request("copyNotes", {})
      if (res.ok) {
        showToast("복사됨!")
        return
      }
      throw new Error(res.error || "copy failed")
    } catch {
      try {
        await navigator.clipboard.writeText(notesText)
        showToast("복사됨!")
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        showToast("복사 실패")
      }
    }
  }

  const shareAll = async (): Promise<void> => {
    if (notes.length === 0) {
      showToast("받아쓴 내용이 없어요")
      return
    }
    try {
      const res = await mentra.request("shareNotes", {title: "현장 받아쓰기"})
      if (res.ok) {
        showToast(res.cancelled ? "공유 취소" : "공유 창 열림 — 피클 선택")
        return
      }
      throw new Error(res.error || "share failed")
    } catch {
      try {
        if (typeof navigator.share === "function") {
          await navigator.share({title: "현장 받아쓰기", text: notesText})
          showToast("공유 창 열림 — 피클 선택")
        } else {
          await navigator.clipboard.writeText(notesText)
          showToast("공유 미지원 → 복사됨!")
        }
      } catch (e) {
        if (e && (e as {name?: string}).name === "AbortError") return
        setError(e instanceof Error ? e.message : String(e))
        showToast("공유 실패")
      }
    }
  }

  const startEdit = (id: string, text: string): void => {
    setEditingId(id)
    setEditText(text)
  }

  const cancelEdit = (): void => {
    setEditingId(null)
    setEditText("")
  }

  const saveEdit = async (id: string): Promise<void> => {
    const t = editText.replace(/\s+/g, " ").trim()
    if (!t) return
    cancelEdit()
    // v1.6.0 — editingId may belong to a memo (🗒) or a farm record (📝).
    if (memos.some((m) => m.id === id)) await run(mentra.request("updateMemo", {id, text: t}))
    else await run(mentra.request("updateNote", {id, text: t}))
  }

  const removeNote = async (id: string): Promise<void> => {
    if (editingId === id) cancelEdit()
    await run(mentra.request("removeNote", {id}))
  }

  const addKeyword = (): void => {
    const k = newKeyword.trim()
    if (!k) return
    if (s.settings.keywords.indexOf(k) !== -1) {
      setNewKeyword("")
      return
    }
    setNewKeyword("")
    updateSettings({keywords: [...s.settings.keywords, k]})
  }

  const addApp = (): void => {
    const a = newApp.trim()
    if (!a) return
    if (s.settings.apps.indexOf(a) !== -1) {
      setNewApp("")
      return
    }
    setNewApp("")
    updateSettings({apps: [...s.settings.apps, a]})
  }

  const voiceHint =
    s.lastVoice ||
    (s.settings.voiceControl
      ? s.settings.dictateEnabled
        ? `말해보세요: "메모 우유 사기" · ${curFilter.example} · "3745 완료" · "조회 3157" · "스크롤 멈춰/켜" · "다음" · "피클로 보내" · "새로 시작"`
        : '받아쓰기 꺼짐 — "3745 완료" 체크는 됨 · "받아쓰기 켜"로 켜기'
      : "음성 체크 꺼짐 (설정에서 켜기)")

  // ── v1.1.0 개체 이력 DB ────────────────────────────────────────
  const loadDbText = async (text: string, okMsg: string): Promise<void> => {
    try {
      setError(null)
      const next = await mentra.request("loadCowDb", {text})
      setState(next)
      if (next.cowDbError) showToast(`DB 오류: ${next.cowDbError}`)
      else showToast(okMsg)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const onDbFile = async (e: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = e.target.files && e.target.files[0]
    if (!file) return
    try {
      const text =
        typeof file.text === "function"
          ? await file.text()
          : await new Promise<string>((resolve, reject) => {
              const r = new FileReader()
              r.onload = () => resolve(String(r.result || ""))
              r.onerror = () => reject(r.error)
              r.readAsText(file)
            })
      await loadDbText(text, `개체 DB 불러옴 · ${file.name}`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    e.target.value = ""
  }

  const submitDbPaste = async (): Promise<void> => {
    const text = dbPaste.trim()
    if (!text) return
    await loadDbText(text, "개체 DB 불러옴 (붙여넣기)")
    setDbPaste("")
  }

  const onClearDb = (): void => {
    if (!confirmClearDb) {
      setConfirmClearDb(true)
      setTimeout(() => setConfirmClearDb(false), 3000)
      return
    }
    setConfirmClearDb(false)
    void run(mentra.request("clearCowDb", {}))
    showToast("개체 DB 비움")
  }

  const submitLookup = async (): Promise<void> => {
    const q = lookupQuery.trim()
    if (!q) return
    try {
      setError(null)
      const next = await mentra.request("lookupCow", {query: q})
      setState(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const closeHistory = (): void => {
    void run(mentra.request("closeHistory", {}))
  }

  // ── v1.2.0 자동 스크롤 · 긴 글/피클 답변 ───────────────────────────
  const autoScrollOn = s.settings.autoScroll !== false
  const scrollSpeed: ScrollSpeed = s.settings.scrollSpeed || "normal"

  const submitDoc = async (): Promise<void> => {
    const text = docText.trim()
    if (!text) return
    try {
      setError(null)
      await mentra.request("showDoc", {text, title: docTitle.trim()})
      const next = await mentra.request("rerender", {})
      setState(next)
      showToast("안경에 띄웠어요 — 자동으로 스크롤해요")
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const closeDoc = (): void => {
    void run(mentra.request("closeDoc", {}))
  }

  const pasteDocFromClipboard = async (): Promise<void> => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        const t = await navigator.clipboard.readText()
        if (t && t.trim()) {
          setDocText(t)
          showToast("클립보드에서 붙여넣음")
          return
        }
        showToast("클립보드가 비어 있어요")
        return
      }
    } catch {
      // fall through
    }
    showToast("붙여넣으려면 입력창을 길게 눌러 붙여넣기")
  }

  const stepScroll = (delta: number): void => {
    void run(mentra.request("scrollStep", {delta}))
  }

  return (
    <div className="app">
      <header className="topbar">
        <h1>피클 G2 체크리스트</h1>
        <button
          type="button"
          className={`display-badge ${badgeTone}`}
          title="눌러서 안경에 다시 띄우기"
          onClick={forceRerender}
        >
          <span className="dot" />
          <span className="badge-text">{displayDebug}</span>
        </button>
        <div className="pills">
          <button
            type="button"
            className={`pill ${s.visible ? "on" : "off"}`}
            onClick={() => void toggleVisible()}
          >
            {s.visible ? "안경 표시 중" : "안경 숨김"}
          </button>
          <span className="pill count">
            ✓ {done}/{total} · 📝 {notes.length}
            {memos.length > 0 ? ` · 🗒 ${memos.length}` : ""}
          </span>
          {s.activeFarm ? <span className="pill on">🏠 {s.activeFarm}</span> : null}
          {pages > 1 ? (
            <span className="pill count">
              페이지 {s.page + 1}/{pages}
            </span>
          ) : null}
        </div>
        <div className={`voice-line ${s.settings.voiceControl ? "" : "off"}`}>
          <span className="mic">🎤</span>
          <span className="voice-text">
            {s.settings.voiceControl ? voiceHint : "음성 체크 꺼짐 (설정에서 켜기)"}
          </span>
        </div>
        <div className="voice-diag" aria-live="polite">
          <span className={`vbadge ${voiceStateTone}`}>{voiceStateLabel}</span>
          <span className="vlast">마지막 인식: {lastRecognized}</span>
        </div>
      </header>

      {error ? <div className="error">오류: {error}</div> : null}

      {/* ── 1) 체크리스트 ─────────────────────────────────────── */}
      <section className="card">
        <div className="card-head checklist-head">
          <h2>{s.title || "체크리스트"}</h2>
          {total > 0 ? (
            <div className="head-actions" role="group" aria-label="번호순 정렬">
              <button
                type="button"
                className="btn ghost small-btn"
                disabled={total < 2}
                title="4자리 개체번호 오름차순으로 정렬 (=== 구분선은 그대로)"
                onClick={sortChecklist}
              >
                번호순 정렬
              </button>
              <button
                type="button"
                className="btn ghost small-btn"
                disabled={!hasOriginalOrder}
                title="정렬하기 전에 붙여넣은 순서로 되돌리기"
                onClick={restoreOrder}
              >
                원래대로
              </button>
            </div>
          ) : null}
          <span className="muted small">
            {total === 0
              ? "목록 없음"
              : `${s.sourceId && s.sourceId.indexOf("notif:") === 0 ? "알림에서 고정" : "붙여넣은 목록"} · ✓ ${done}/${total}`}
          </span>
        </div>

        {/* v1.2.0 — 안경 자동 스크롤 ON/OFF + 속도 */}
        <div className="scroll-controls">
          <button
            type="button"
            className={`btn dictate-toggle ${autoScrollOn ? "on" : "off"}`}
            aria-pressed={autoScrollOn}
            onClick={() => updateSettings({autoScroll: !autoScrollOn})}
          >
            {autoScrollOn ? "🖱 자동 스크롤 ON" : "⏸ 자동 스크롤 OFF"}
          </button>
          <div className="filter-chips" role="group" aria-label="스크롤 속도">
            {SPEED_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                className={`fchip ${scrollSpeed === o.value ? "on" : ""}`}
                aria-pressed={scrollSpeed === o.value}
                onClick={() => updateSettings({scrollSpeed: o.value})}
              >
                {o.label}
              </button>
            ))}
          </div>
          <div className="filter-chips" role="group" aria-label="한 화면 줄 수">
            <span className="muted small">한 화면 줄 수</span>
            {SCREEN_OPTIONS.map((o) => (
              <button
                key={String(o.value)}
                type="button"
                className={`fchip ${screenRows === o.value ? "on" : ""}`}
                aria-pressed={screenRows === o.value}
                onClick={() => updateSettings({screenRows: o.value})}
              >
                {o.label}
              </button>
            ))}
          </div>
          <div className="scroll-status">
            <span className="muted small">
              {s.scroll
                ? s.scroll.overflow
                  ? `안경 화면 [${s.scroll.window}/${s.scroll.windows}] · ${s.scroll.rows}줄을 ${s.scroll.viewport}줄씩 ${autoScrollOn ? (scrollSpeed === "slow" ? "4초" : scrollSpeed === "fast" ? "1.5초" : "2.5초") + "마다" : "멈춤"} (한 화면 ${s.scroll.viewport + 1}줄) · ${screenRows === "auto" ? "자동(최대)" : `${screenRows}줄`}`
                  : `안경 화면 1/1 · ${s.scroll.rows}줄 (한 화면에 다 보임 · 최대 ${s.scroll.viewport + 1}줄)`
                : "안경에 표시할 내용 없음"}
            </span>
            {s.scroll && s.scroll.overflow ? (
              <span className="scroll-step">
                <button type="button" className="btn ghost small-btn" onClick={() => stepScroll(-1)}>
                  ◀ 이전
                </button>
                <button type="button" className="btn ghost small-btn" onClick={() => stepScroll(1)}>
                  다음 ▶
                </button>
              </span>
            ) : null}
          </div>
          {s.scroll && s.scroll.visible.length > 0 && s.scroll.kind !== "doc" ? (
            <pre className="glass-mini" aria-label="안경 지금 화면">
              {"[" + (s.scroll.window) + "/" + (s.scroll.windows) + "] " + s.scroll.header + "\n" + s.scroll.visible.join("\n")}
            </pre>
          ) : null}
        </div>

        {total === 0 ? (
          <p className="muted">목록이 비어 있어요. 아래에 붙여넣거나, 알림을 받으면 여기에 표시됩니다.</p>
        ) : (
          <>
            <div className="items">
              {items.map((it, idx) => {
                const onPage = idx >= pageStart && idx < pageEnd
                return (
                  <div className={`item ${it.done ? "done" : ""} ${onPage ? "onpage" : ""}`} key={it.id}>
                    <button
                      type="button"
                      className="item-main"
                      onClick={() => void run(mentra.request("toggleItem", {id: it.id}))}
                    >
                      <span className="mark">{it.done ? "✓" : "□"}</span>
                      <span className="text">{it.text}</span>
                    </button>
                    <button
                      type="button"
                      className="item-del"
                      aria-label="이 항목 지우기"
                      onClick={() => void run(mentra.request("removeItem", {id: it.id}))}
                    >
                      ✕
                    </button>
                  </div>
                )
              })}
            </div>

            {pages > 1 ? (
              <div className="pager">
                <button
                  type="button"
                  className="btn"
                  disabled={!canPrev}
                  onClick={() => void run(mentra.request("setPage", {page: s.page - 1}))}
                >
                  ◀ 이전
                </button>
                <span className="pager-num">
                  {s.page + 1} / {pages}
                </span>
                <button
                  type="button"
                  className="btn"
                  disabled={!canNext}
                  onClick={() => void run(mentra.request("setPage", {page: s.page + 1}))}
                >
                  다음 ▶
                </button>
              </div>
            ) : null}
          </>
        )}

        <div className="actions">
          <button type="button" className="btn" onClick={() => void toggleVisible()}>
            {s.visible ? "안경 화면 숨기기" : "안경에 다시 표시"}
          </button>
          <button type="button" className={`btn ${confirmClear ? "danger" : "ghost"}`} onClick={onClear}>
            {confirmClear ? "정말 전체 지우기" : "전체 지우기"}
          </button>
        </div>
      </section>

      {/* ── 1.7) 🗒 메모 모음 (v1.6.0 — "메모 …" 명령 전용, 현장 기록과 분리) ── */}
      <section className="card memo-card">
        <div className="card-head">
          <h2>🗒 메모 모음</h2>
          <span className="muted small">{memos.length}개 · 안경에 "메모 …"라고 말한 것만</span>
        </div>
        <div className="big-actions">
          <button type="button" className="btn primary big" onClick={() => void copyMemos()}>
            메모 전체 복사
          </button>
          <button
            type="button"
            className={`btn ${confirmClearMemos ? "danger" : "ghost"} big`}
            onClick={onClearMemos}
          >
            {confirmClearMemos ? "정말 메모 모두 지우기" : "메모 모두 비우기"}
          </button>
        </div>
        {memos.length === 0 ? (
          <p className="muted">
            안경 보고 <b>"메모 …"</b>라고 말하면 여기에만 따로 모여요. 예: <b>"메모 우유 사기"</b> ·{" "}
            <b>"메모 내일 9시 농협"</b> — 현장 기록(📝)과 섞이지 않습니다. 말하는 중에는 안경에{" "}
            <b>🎙 메모: …</b> 로 미리 보이고, 저장되면 맨 아래 <b>🗒 …</b> 줄로 보입니다.
          </p>
        ) : (
          <div className="items">
            {recentMemos.map((m, i) => (
              <div className="item note memo" key={m.id}>
                {editingId === m.id ? (
                  <div className="note-edit">
                    <input
                      className="input"
                      type="text"
                      value={editText}
                      autoFocus
                      onChange={(e) => setEditText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void saveEdit(m.id)
                        else if (e.key === "Escape") cancelEdit()
                      }}
                    />
                    <button type="button" className="btn primary small-btn" onClick={() => void saveEdit(m.id)}>
                      저장
                    </button>
                    <button type="button" className="btn ghost small-btn" onClick={cancelEdit}>
                      취소
                    </button>
                  </div>
                ) : (
                  <>
                    <button type="button" className="item-main" onClick={() => startEdit(m.id, m.text)}>
                      <span className="rec-badge memo-badge">🗒 메모</span>
                      <span className="text">
                        {i === 0 ? <span className="note-new">최신</span> : null}
                        {m.text}
                      </span>
                      <span className="note-time">{formatTime(m.ts)}</span>
                    </button>
                    <button
                      type="button"
                      className="item-del"
                      aria-label="이 메모 지우기"
                      onClick={() => void removeMemo(m.id)}
                    >
                      ✕
                    </button>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ── 1.5) 📄 긴 글 · 피클 답변 안경에 띄우기 (v1.2.0) ───────── */}
      <section className="card doc-card">
        <div className="card-head">
          <h2>📄 긴 글 · 피클 답변 안경에 띄우기</h2>
          <span className="muted small">
            {s.doc && s.scroll && s.scroll.kind === "doc"
              ? `안경에 표시 중 [${s.scroll.window}/${s.scroll.windows}]`
              : `한 화면 ${screenRows === "auto" ? "자동(최대)" : `${screenRows}줄`}을 넘으면 자동 스크롤`}
          </span>
        </div>
        <input
          className="input"
          type="text"
          placeholder="제목 (선택 — 예: 피클 답변, 진료 메모)"
          value={docTitle}
          onChange={(e) => setDocTitle(e.target.value)}
        />
        <textarea
          className="textarea"
          rows={5}
          placeholder="피클 채팅 답변이나 긴 글을 여기에 붙여넣으세요. 줄바꿈대로 안경에 맞춰 줄을 나누고, 한 화면(기본 7줄)을 넘으면 2.5초마다 한 줄씩 자동으로 스크롤하며 끝까지 보여 줍니다."
          value={docText}
          onChange={(e) => setDocText(e.target.value)}
        />
        <div className="big-actions">
          <button type="button" className="btn ghost big" onClick={() => void pasteDocFromClipboard()}>
            📋 클립보드 붙여넣기
          </button>
          <button type="button" className="btn primary big" disabled={!docText.trim()} onClick={() => void submitDoc()}>
            안경으로 보내기
          </button>
        </div>
        {s.doc && s.scroll && s.scroll.kind === "doc" ? (
          <>
            <pre className="glass-mini" aria-label="안경 지금 화면">
              {"[" + s.scroll.window + "/" + s.scroll.windows + "] " + s.scroll.header + "\n" + s.scroll.visible.join("\n")}
            </pre>
            <div className="actions">
              <button type="button" className="btn ghost small-btn" onClick={() => stepScroll(-1)}>
                ◀ 이전
              </button>
              <button type="button" className="btn ghost small-btn" onClick={() => stepScroll(1)}>
                다음 ▶
              </button>
              <button type="button" className="btn ghost small-btn" onClick={closeDoc}>
                긴 글 닫기 (체크리스트로)
              </button>
            </div>
          </>
        ) : null}
        <p className="muted small">
          긴 글은 체크리스트·받아쓰기를 건드리지 않고 안경에 따로 띄워요(공개 저장소에는 저장되지 않음). 안경을{" "}
          <b>한 번 탭</b>하거나 <b>"닫아"</b>라고 말해도 닫힙니다. 말로 <b>"스크롤 멈춰"</b> · <b>"스크롤 켜"</b> ·{" "}
          <b>"다음"</b> · <b>"다시 처음"</b>도 돼요.
        </p>
      </section>

      {/* ── 2) 📝 현장 기록 모음 (기록·감정·수정·처치·비육·분만 + 📅 일정, v1.6.0) ── */}
      <section className="card records-card">
        <div className="card-head">
          <h2>📝 현장 기록 모음</h2>
          <span className="muted small">
            📝 {notes.length}줄 · 최신순{scheduleNotes.length > 0 ? ` · 📅 일정 ${scheduleNotes.length}` : ""}
            {notesPages > 1 ? ` · ${notesPage + 1}/${notesPages}쪽` : ""}
          </span>
        </div>

        {!s.settings.voiceControl ? (
          <div className="error warn">
            음성 받아쓰기가 꺼져 있어요.{" "}
            <button type="button" className="btn small-btn" onClick={() => updateSettings({voiceControl: true})}>
              음성 켜기
            </button>
          </div>
        ) : null}

        {/* 받아쓰기 ON/OFF + 받아쓰기 신호 3종 칩 — 현장 1탭 전환 */}
        <div className="dictate-controls">
          <button
            type="button"
            className={`btn dictate-toggle ${dictateOn ? "on" : "off"}`}
            aria-pressed={dictateOn}
            onClick={() => updateSettings({dictateEnabled: !dictateOn})}
          >
            {dictateOn ? "🎙 받아쓰기 ON" : "🔇 받아쓰기 OFF"}
          </button>
          <div className="filter-chips" role="group" aria-label="받아쓰기 신호 필터">
            {FILTER_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                className={`fchip ${s.settings.dictateFilter === o.value ? "on" : ""}`}
                aria-pressed={s.settings.dictateFilter === o.value}
                onClick={() => updateSettings({dictateFilter: o.value})}
              >
                {o.label}
              </button>
            ))}
          </div>
          <p className="muted small dictate-hint">
            {dictateOn
              ? `지금 신호: ${curFilter.label} — 예: ${dictateExample}`
              : '받아쓰기 꺼짐 — "3745 완료/취소" 체크 명령만 동작합니다.'}{" "}
            말로도 <b>"받아쓰기 켜"</b> / <b>"받아쓰기 꺼"</b>. <b>"메모 …"</b>는 🗒 메모 모음으로 따로 모입니다.
          </p>
        </div>

        {s.voiceFiltered && dictateOn && s.settings.dictateFilter !== "all" ? (
          <div className="error warn filtered-note" role="status">
            <span>
              방금 <b>“{s.voiceFiltered.text}”</b> 는 잡담 필터 때문에 저장되지 않았어요. (안경에는 표시하지 않음)
            </span>
            <button
              type="button"
              className="btn primary small-btn"
              onClick={() => updateSettings({dictateFilter: "all"})}
            >
              🎙 전부 받아쓰기로 바꾸기
            </button>
          </div>
        ) : null}

        {/* v1.6.0 — 현장 기록 종류: 전체 / 📝 기록 / 📅 일정 */}
        <div className="filter-chips record-tabs" role="group" aria-label="현장 기록 종류">
          <button
            type="button"
            className={`fchip ${recordTab === "all" ? "on" : ""}`}
            aria-pressed={recordTab === "all"}
            onClick={() => setRecordTab("all")}
          >
            전체 {notes.length}
          </button>
          <button
            type="button"
            className={`fchip ${recordTab === "record" ? "on" : ""}`}
            aria-pressed={recordTab === "record"}
            onClick={() => setRecordTab("record")}
          >
            📝 기록 {farmRecords.length}
          </button>
          <button
            type="button"
            className={`fchip ${recordTab === "schedule" ? "on" : ""}`}
            aria-pressed={recordTab === "schedule"}
            onClick={() => setRecordTab("schedule")}
          >
            📅 일정 {scheduleNotes.length}
          </button>
        </div>

        <div className="big-actions">
          <button type="button" className="btn primary big" onClick={() => void copyAll()}>
            기록 전체 복사
          </button>
          <button type="button" className="btn big share" onClick={() => void shareAll()}>
            피클로 공유
          </button>
        </div>

        {tabNotes.length === 0 ? (
          <p className="muted">
            {!dictateOn ? (
              <>받아쓰기가 꺼져 있어요. 위 <b>받아쓰기 ON</b>을 누르거나 "받아쓰기 켜"라고 말하세요.</>
            ) : recordTab === "schedule" ? (
              <>📅 일정으로 저장된 기록이 없어요. 예: <b>"일정 내일 오후 3시 치과"</b></>
            ) : recordTab === "record" ? (
              <>현장 기록이 없어요. 예: {dictateExample}</>
            ) : (
              <>
                안경 보고 말하면 체크리스트 옆에 바로 받아씁니다. 모드 전환 필요 없음.
                <br />
                예: {dictateExample}
              </>
            )}
          </p>
        ) : (
          <div className="items">
            {recentNotes.map((n, i) => {
              const badge = recordBadgeOf(n.text)
              return (
                <div className="item note" key={n.id}>
                  {editingId === n.id ? (
                    <div className="note-edit">
                      <input
                        className="input"
                        type="text"
                        value={editText}
                        autoFocus
                        onChange={(e) => setEditText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void saveEdit(n.id)
                          else if (e.key === "Escape") cancelEdit()
                        }}
                      />
                      <button type="button" className="btn primary small-btn" onClick={() => void saveEdit(n.id)}>
                        저장
                      </button>
                      <button type="button" className="btn ghost small-btn" onClick={cancelEdit}>
                        취소
                      </button>
                    </div>
                  ) : (
                    <>
                      <button type="button" className="item-main" onClick={() => startEdit(n.id, n.text)}>
                        <span className={`rec-badge ${badge.cls}`}>{badge.label}</span>
                        <span className="text">
                          {i === 0 && notesPage === 0 ? <span className="note-new">최신</span> : null}
                          {n.text}
                        </span>
                        <span className="note-time">{formatTime(n.ts)}</span>
                      </button>
                      <button
                        type="button"
                        className="item-del"
                        aria-label="이 현장 기록 지우기"
                        onClick={() => void removeNote(n.id)}
                      >
                        ✕
                      </button>
                    </>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {recordTab === "all" && notesPages > 1 ? (
          <div className="pager">
            <button
              type="button"
              className="btn small-btn"
              disabled={notesPage >= notesPages - 1}
              onClick={() => void run(mentra.request("setNotesPage", {page: Math.min(notesPages - 1, notesPage + 1)}))}
            >
              ◀ 이전 기록
            </button>
            <span className="pager-num">
              최근 {notesPage + 1} / {notesPages}
            </span>
            <button
              type="button"
              className="btn small-btn"
              disabled={notesPage <= 0}
              onClick={() => void run(mentra.request("setNotesPage", {page: Math.max(0, notesPage - 1)}))}
            >
              최신 ▶
            </button>
          </div>
        ) : null}

        <div className="actions">
          <button
            type="button"
            className={`btn ${confirmClearNotes ? "danger" : "ghost"}`}
            onClick={onClearNotes}
          >
            {confirmClearNotes ? "정말 모두 비우기" : "현장 기록 모두 비우기"}
          </button>
        </div>
      </section>

      {/* ── 2.4) 🔍 조회 내역 (v1.6.0 — 개체 조회 로그) ───────────── */}
      <section className="card lookup-card">
        <div className="card-head">
          <h2>🔍 조회 내역</h2>
          <span className="muted small">{lookupHistory.length}건 · 최신순 · 줄을 누르면 안경에 다시 띄워요</span>
        </div>
        <div className="big-actions">
          <button type="button" className="btn ghost big" onClick={() => void copyAllLookups()}>
            내역 전체 복사
          </button>
          <button
            type="button"
            className={`btn ${confirmClearLookups ? "danger" : "ghost"} big`}
            onClick={onClearLookups}
          >
            {confirmClearLookups ? "정말 내역 모두 지우기" : "내역 지우기"}
          </button>
        </div>
        {lookupHistory.length === 0 ? (
          <p className="muted">
            안경에 대고 개체번호를 조회하면(<b>"조회 3745"</b> · <b>"3745번"</b> · <b>"다솜목장 4496"</b>) 시간 · 농장 ·
            상태 · KPN 요약과 함께 여기에 쌓입니다.
          </p>
        ) : (
          <div className="items">
            {lookupHistory.map((l) => (
              <div className="item lookup" key={l.id}>
                <button
                  type="button"
                  className="item-main lookup-main"
                  onClick={() => viewLookup(l.id)}
                  title="안경에 다시 띄우기"
                >
                  <span className="lookup-num">{l.n}</span>
                  <span className="lookup-body">
                    <span className="lookup-meta">
                      {l.farm ? `${l.farm} · ` : ""}
                      {formatTime(l.at)} · {l.via === "voice" ? "🎙 음성" : "📱 폰"}
                    </span>
                    <span className="lookup-sum">{l.summary}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="item-side"
                  aria-label="이 조회 복사"
                  onClick={() => void copyLookup(l.id)}
                >
                  복사
                </button>
                <button
                  type="button"
                  className="item-del"
                  aria-label="이 조회 내역 지우기"
                  onClick={() => removeLookup(l.id)}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ── 2.5) 개체 이력 DB (v1.1.0) ────────────── */}
      <section className="card">
        <div className="card-head">
          <h2>🐄 개체 이력 DB</h2>
          <span className="muted small">
            {s.cowDb ? `${s.cowDb.count.toLocaleString()}두 · ${s.cowDb.updatedAt || "업데이트 시각 없음"}` : "없음"}
          </span>
        </div>

        {s.cowDbError ? <div className="error">DB 오류: {s.cowDbError}</div> : null}

        <p className="muted small">
          {s.cowDb
            ? '이력 DB는 폰에만 저장돼 있어요(공개 저장소에 올라가지 않음). 안경에 대고 "조회 3157" · "3157 이력" · "3157번" · "소 3157" · "다솜목장 4496"처럼 말하거나, 체크리스트에 없는 번호만 말해도 이력이 떠요.'
            : '번식개체에서 뽑은 개체 이력 JSON 파일(또는 붙여넣기)을 불러오면 안경에서 개체번호로 이력을 조회할 수 있어요.'}
        </p>

        <div className="addrow">
          <label className="btn primary small-btn file-btn">
            📂 파일 불러오기 (.json)
            <input
              type="file"
              accept=".json,application/json"
              style={{display: "none"}}
              onChange={(e) => void onDbFile(e)}
            />
          </label>
          <button
            type="button"
            className={`btn ${confirmClearDb ? "danger" : "ghost"} small-btn`}
            disabled={!s.cowDb}
            onClick={onClearDb}
          >
            {confirmClearDb ? "정말 DB 비우기" : "DB 비우기"}
          </button>
        </div>

        <textarea
          className="textarea"
          rows={3}
          placeholder='또는 개체 DB JSON을 여기에 붙여넣으세요 ({"updatedAt":"...","cows":[...]})'
          value={dbPaste}
          onChange={(e) => setDbPaste(e.target.value)}
        />
        <div className="actions">
          <button
            type="button"
            className="btn primary"
            disabled={!dbPaste.trim()}
            onClick={() => void submitDbPaste()}
          >
            JSON 불러오기
          </button>
        </div>

        <div className="addrow db-lookup">
          <input
            className="input"
            type="text"
            inputMode="numeric"
            placeholder="개체번호 4자리 (예: 3157, 다솜목장 4496)"
            value={lookupQuery}
            onChange={(e) => setLookupQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitLookup()
            }}
          />
          <button type="button" className="btn primary" disabled={!lookupQuery.trim()} onClick={() => void submitLookup()}>
            안경에 띄우기
          </button>
        </div>

        {s.history ? (
          <div className="db-history">
            <div className="db-history-head">
              <b>
                안경 표시 중: {s.history.n}
                {s.history.farm ? ` · ${s.history.farm}` : ""}
              </b>
              <button type="button" className="btn ghost small-btn" onClick={closeHistory}>
                이력 닫기
              </button>
            </div>
            {s.history.matches.length === 0 ? (
              <p className="muted small">
                {s.history.noDb ? "이력 DB가 없어요. 위에서 파일을 불러오세요." : "등록된 개체가 없어요."}
              </p>
            ) : (
              <div className="items">
                {s.history.matches.map((c) => (
                  <div className="item note" key={c.id}>
                    <span className="text">
                      <b>
                        {c.f} {c.n}
                      </b>{" "}
                      ({c.full.replace(/\s+/g, "-")}) · 수정 {c.ai || "-"}
                      {c.r > 0 ? ` · ${c.r}차` : ""} · KPN {c.k || "-"} · {c.p || "-"}
                      {c.m ? ` · 특이 ${c.m}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </section>

      {/* ── 3) 붙여넣기 ─────────────────────────────────────────── */}
      <section className="card">
        <h2>목록 붙여넣기</h2>
        <input
          className="input"
          type="text"
          placeholder="목록 이름 (예: 여성일, 권영학)"
          value={pasteTitle}
          onChange={(e) => setPasteTitle(e.target.value)}
        />
        <textarea
          className="textarea"
          rows={5}
          placeholder={"한 줄에 하나씩 붙여넣으세요.\n예)\n0612 수정\n0231 낭종\n- 0455 감정"}
          value={pasteText}
          onChange={(e) => setPasteText(e.target.value)}
        />
        <div className="actions">
          <button type="button" className="btn primary" onClick={() => void submitPaste()} disabled={!pasteText.trim()}>
            안경에 띄우기
          </button>
        </div>
        <p className="muted small">
          한 줄이 한 항목이 됩니다. 줄 앞의 -, •, [ ], ☐ 같은 기호는 자동으로 정리되고, [x]·✓로
          시작하는 줄은 완료로 들어갑니다.
        </p>
      </section>

      {/* ── 4) 최근 알림 ─────────────────────────────────────────── */}
      <section className="card">
        <div className="card-head">
          <h2>최근 피클 알림</h2>
          <span className="muted small">{s.notifications.length}개</span>
        </div>
        {s.notifications.length === 0 ? (
          <p className="muted">
            아직 받은 알림이 없어요. 피클 앱(또는 키워드) 알림이 오면 여기에 쌓이고, 자동 고정이 켜져 있으면
            바로 안경에 표시됩니다.
          </p>
        ) : (
          <div className="notifs">
            {s.notifications.map((n) => (
              <div className="notif" key={n.id}>
                <div className="notif-top">
                  <span className="app">{n.app || "알림"}</span>
                  <span className="tag">{n.matchedBy === "app" ? "피클 앱" : "키워드"}</span>
                  <span className="time">{formatTime(n.timestamp)}</span>
                </div>
                {n.title ? <div className="notif-title">{n.title}</div> : null}
                {n.content ? <div className="notif-content">{n.content}</div> : null}
                <div className="actions">
                  <button
                    type="button"
                    className="btn primary small-btn"
                    disabled={n.items.length === 0}
                    onClick={() => void run(mentra.request("pinNotification", {id: n.id}))}
                  >
                    안경에 고정{n.items.length ? ` (${n.items.length}줄)` : ""}
                  </button>
                  <button
                    type="button"
                    className="btn ghost small-btn"
                    onClick={() => void run(mentra.request("deleteNotification", {id: n.id}))}
                  >
                    목록에서 지우기
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ── 5) 설정 ─────────────────────────────────────────────── */}
      <section className="card">
        <button type="button" className="section-toggle" onClick={() => setShowSettings((v) => !v)}>
          <h2>알림 규칙 설정</h2>
          <span className="muted">{showSettings ? "접기 ▲" : "펼치기 ▼"}</span>
        </button>

        {showSettings ? (
          <div className="settings">
            <label className="switch">
              <input
                type="checkbox"
                checked={s.settings.voiceControl}
                onChange={(e) => updateSettings({voiceControl: e.target.checked})}
              />
              <span>음성 체크 · 현장 받아쓰기 (안경 마이크)</span>
            </label>
            <p className="muted small">
              안경 마이크에 대고 <b>"3745 완료"</b>, <b>"3745 취소"</b>, {curFilter.example}, <b>"메모 우유 사기"</b>, <b>"다음 페이지"</b>,{" "}
              <b>"방금 삭제"</b>, <b>"화면 숨겨"</b>, <b>"되돌리기"</b>, <b>"받아쓰기 켜/꺼"</b>, <b>"피클로 보내"</b>,{" "}
              <b>"새로 시작"</b>처럼 말합니다. 받아쓰기 신호
              필터는 받아쓰기 카드 위 칩에서 1탭으로 바꿉니다. 개체 이력은 <b>"조회 3157"</b> · <b>"3157번"</b> ·{" "}
              <b>"다솜목장 4496"</b>처럼 말합니다.
            </p>
            <div className="field">
              <div className="field-label">음성 인식 방식 (안경 마이크)</div>
              <div className="filter-chips" role="group" aria-label="음성 인식 방식">
                <button
                  type="button"
                  className={`fchip ${voiceLang === "ko" ? "on" : ""}`}
                  aria-pressed={voiceLang === "ko"}
                  onClick={() => updateSettings({voiceLang: "ko"})}
                >
                  한국어 전용 (ko-KR)
                </button>
                <button
                  type="button"
                  className={`fchip ${voiceLang === "auto" ? "on" : ""}`}
                  aria-pressed={voiceLang === "auto"}
                  onClick={() => updateSettings({voiceLang: "auto"})}
                >
                  자동 감지 (on)
                </button>
              </div>
              <p className="muted small">
                구독 상태: <b>{voiceStateLabel}</b> · 마지막 인식: <b>{lastRecognized}</b>
                {voiceDiag?.error ? ` · 오류: ${voiceDiag.error}` : ""}
                <br />
                기본은 실시간 번역과 같은 <b>한국어 전용 ko-KR</b> 스트림이고, 구독이 안 되면 자동 감지(on)로 넘어갑니다.{" "}
                한참 말해도 마지막 인식이 안 바뀌면 다른 방식으로 바꿔 보세요.
              </p>
            </div>
            <label className="switch">
              <input
                type="checkbox"
                checked={s.settings.cowBareLookup !== false}
                onChange={(e) => updateSettings({cowBareLookup: e.target.checked})}
              />
              <span>개체번호만 말해도 이력 조회 (DB 있고 체크리스트에 없을 때)</span>
            </label>
            <label className="switch">
              <input
                type="checkbox"
                checked={s.settings.listen}
                onChange={(e) => updateSettings({listen: e.target.checked})}
              />
              <span>알림 읽어서 안경에 띄우기</span>
            </label>
            <label className="switch">
              <input
                type="checkbox"
                checked={s.settings.autoPin}
                onChange={(e) => updateSettings({autoPin: e.target.checked})}
              />
              <span>알림이 오면 바로 안경에 고정</span>
            </label>

            <div className="field">
              <div className="field-label">피클로 볼 앱 이름</div>
              <div className="chips">
                {s.settings.apps.map((a) => (
                  <span className="chip" key={a}>
                    {a}
                    <button
                      type="button"
                      aria-label={`${a} 빼기`}
                      onClick={() => updateSettings({apps: s.settings.apps.filter((x) => x !== a)})}
                    >
                      ✕
                    </button>
                  </span>
                ))}
              </div>
              <div className="addrow">
                <input
                  className="input"
                  type="text"
                  placeholder="앱 이름 추가 (예: Pickle)"
                  value={newApp}
                  onChange={(e) => setNewApp(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") addApp()
                  }}
                />
                <button type="button" className="btn" onClick={addApp}>
                  추가
                </button>
              </div>
            </div>

            <div className="field">
              <div className="field-label">알림 문구에 이 말이 있으면 받기</div>
              <div className="chips">
                {s.settings.keywords.map((k) => (
                  <span className="chip" key={k}>
                    {k}
                    <button
                      type="button"
                      aria-label={`${k} 빼기`}
                      onClick={() => updateSettings({keywords: s.settings.keywords.filter((x) => x !== k)})}
                    >
                      ✕
                    </button>
                  </span>
                ))}
              </div>
              <div className="addrow">
                <input
                  className="input"
                  type="text"
                  placeholder="키워드 추가 (예: 낭종)"
                  value={newKeyword}
                  onChange={(e) => setNewKeyword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") addKeyword()
                  }}
                />
                <button type="button" className="btn" onClick={addKeyword}>
                  추가
                </button>
              </div>
              <p className="muted small">
                지금은 <b>[</b> 하나만 있어도 알림이 걸립니다. 대괄호가 들어간 다른 앱 알림까지 받고 싶지
                않으면 키워드에서 [ 를 빼세요.
              </p>
            </div>
          </div>
        ) : null}
      </section>

      {/* ── 6) 안경 조작 도움말 ─────────────────────────────────── */}
      <section className="card help">
        <h2>안경 화면 (자동 스크롤 · 잡담 미표시 · 메모 분리 v1.6.0)</h2>
        <ul>
          <li>머리글 1줄: <b>✓완료/전체 · 📝기록수 · 🗒메모수 · 🎙자동|대기|전체|꺼짐</b> + 스크롤 중이면 <b>[2/5]</b> 진행 표시 (메모가 있을 때만 🗒 표시)</li>
          <li><b>음성 피드백 (v1.5.1 · v1.6.0)</b>: 안경에는 <b>받아쓰기로 저장될 말만</b> 보입니다. 말하는 중에 받아쓰기로 넘어갈 문구(예: <b>🎙 3745 감정 임신</b>, 메모는 <b>🎙 메모: 우유 사기</b>)가 머리글에 4초 먼저 보이고, 저장되면 맨 아래에 현장 기록은 <b>📝 [문구]</b>, 메모는 <b>🗒 [문구]</b> 줄이 바로 보입니다. 잡담처럼 필터에서 걸러질 말은 <b>안경 머리글에도, 저장에도 남지 않고</b> 폰에만 알려 줍니다 (v1.4.0의 <b>🎙 필터됨</b> 안경 표시는 없앴습니다)</li>
          <li>한 화면을 세로 전체(288px)로 꽉 채워 <b>기본 7줄(머리글 1 + 본문 6)</b> — 호스트가 실제 줄 수를 알려 주면 그 최대치를 쓰고, 폰에서 <b>자동(최대) / 5줄 / 6줄 / 7줄 / 8줄</b>로 바로 조절할 수 있습니다</li>
          <li>긴 줄은 한글 약 27자(영문·숫자 섞이면 35~45자)로 자동 줄바꿈되고, 한 화면을 넘으면 <b>자동 스크롤</b>로 한 줄씩 내려가며 전체를 순서대로 보여 줍니다 (끝에서 잠시 멈췄다가 처음으로 순환)</li>
          <li>기본 <b>보통 2.5초</b>당 1줄 · 폰에서 <b>느리게 4초 / 보통 2.5초 / 빠르게 1.5초</b>와 ON/OFF 선택 (기본 ON)</li>
          <li>둘 다 있으면 본문을 반으로 나눠 위쪽 체크리스트(현재 페이지) + 아래쪽 최신 현장 기록(📝)·메모(🗒) (기본 3+3줄) · 체크리스트만 있으면 6줄, 받아쓰기만 있으면 최신 6줄</li>
          <li>새 문장이 들어오면 안경은 맨 아래(최신 📝/🗒 줄)로 바로 이동합니다</li>
        </ul>
        <h2>안경 조작법 (G2)</h2>
        <ul>
          <li>위로 스와이프 → 다음 페이지</li>
          <li>아래로 스와이프 → 이전 페이지</li>
          <li>한 번 탭 → 지금 페이지의 첫 미완료 항목 완료(✓) · 이력 화면이 떠 있을 땐 이력 닫고 보드 복귀</li>
          <li>두 번 탭 → 방금 완료한 항목 되돌리기</li>
          <li>길게 누르기 → 안경 화면 표시 ↔ 숨김</li>
          <li>세 번 탭 → 첫 페이지 · 최신 받아쓰기로</li>
          <li>버튼이 있는 안경: 짧게 → 다음 페이지 / 길게 → 표시 전환</li>
        </ul>
        <h2>음성 명령 (안경 마이크) — 받아쓰기 신호 3종</h2>
        <ul>
          <li>
            <b>🗒 메모 [내용]</b> (v1.6.0): <b>"메모 우유 사기"</b> · <b>"우유 사기 메모해"</b> · STT 오인식 <b>"매모 …"</b> 처럼
            메모 명령어가 든 말은 현장 기록과 섞지 않고 <b>별도의 🗒 메모 모음</b>에만 저장합니다 (필터 무관, 앞·뒤 어디에 있어도 인식).
            듣는 중에는 안경 머리글에 <b>🎙 메모: 우유 사기</b> 로 미리 보이고, 저장되면 맨 아래 <b>🗒 우유 사기</b> 줄이 바로 보입니다.
            체크리스트 자동 체크·현장 기록(📝)·피클로 공유에는 섞이지 않습니다. 본문 없이 <b>"메모"</b>만 말하면 무시.
          </li>
          <li>
            <b>기록·감정·수정만 (자동)</b> (v1.5.0 기본): 목적 명령어가 명확히 든 말만 받아씀 — ① 기록 명령어
            <b>기록·피클·저장</b>(그리고 <b>메모</b>는 🗒 메모 모음으로)이 문장 앞·뒤·중간에 붙은 말("기록 3745 1624" · "3745 임신 기록해줘" —
            명령어는 지우고 본문만 저장) ② <b>감정 · 수정</b>("3745 감정 임신" · "8787 감정 공태" · "3745 수정 1624" · "1234 분할 수정") ③{" "}
            <b>처치 계열</b> <b>처치 · 피지 · 주사 · 사이더 · 지엔</b>("3745 처치 피지" · "8787 주사 지엔") ④ <b>비육 · 분만</b>("1234 비육" · "5678 분만 암") ⑤{" "}
            <b>일정</b>("일정 내일 오후 3시 치과" · "12월 30일 7시 약속 일정" → 메모에 <b>📅 [일정] 내일 오후 3시 치과</b> 로 저장).
            그 밖에 업무 키워드만 있는 말("8787 난산" · "9104 임신")·숫자 둘만 있는 말("3745 1624")·인사·감탄사·일상 대화("응", "그래",
            "밥 먹었어", "오늘 날씨 좋네")·단독 숫자("0231")는 거르고 <b>안경에는 아무것도 표시하지 않습니다</b>(폰 받아쓰기 카드에만 알림).{" "}
            <b>내비게이션·운전 안내</b>("시속"·"km"·"과속"·"단속"·"방지턱"·"우회전"·"신호 위반" 등)는 숫자가 있어도 차단(기록/메모/피클로
            시작한 발화만 예외). <b>"400m"·"60km"·"3분"·"500원"</b>처럼 단위가 붙은 숫자는 개체번호로 안 셈.
          </li>
          <li>
            <b>🏠 농장 [이름]</b> (v1.5.0): <b>"농장 김창호"</b> 라고 말하면 ① 메모에 <b>=== 김창호 ===</b> 구분선을 남기고 ②
            활성 농장을 김창호로 정해 안경 머리글에 <b>🏠 김창호</b> 를 표시하며 ③ 이후 <b>"3745 조회"</b>·<b>"3745번"</b>처럼 농장을 안
            붙인 조회는 활성 농장을 먼저 매칭합니다(그 농장에 없으면 전체 농장에서 다시 찾음). <b>"농장 해제"</b> / <b>"전체 농장"</b> 으로
            초기화. 받아쓰기 필터와 무관하게 항상 동작.
          </li>
          <li>
            <b>호출어 "기록/메모"</b>: <b>"기록 3745 1624"</b> / <b>"메모 9104 임신"</b>처럼 호출어로 시작하거나
            끝에 <b>"… 기록"</b> / <b>"… 기록해"</b> / <b>"… 기록해줘"</b> / <b>"… 기록하자"</b> / <b>"… 저장해"</b> 가 붙은 말만 받아씀
            (명령어·구두점은 지움 · <b>"… 메모해"</b>는 🗒 메모 모음으로). 그 외 잡담은 무시.
          </li>
          <li>
            <b>🎙 전부 받아쓰기</b>: 말한 모든 최종 발화를 받아씀(인사·잡담까지 전부 저장, 기록 명령어가 붙으면 그
            명령어만 지우고 저장). 필터에 막힌 말이 있을 땐 받아쓰기 카드에 뜨는 <b>🎙 전부 받아쓰기로 바꾸기</b> 버튼으로 1탭 전환.
          </li>
          <li>
            <b>"받아쓰기 켜"</b> / <b>"마이크 켜"</b> · <b>"받아쓰기 꺼"</b> / <b>"마이크 꺼"</b> — 받아쓰기 ON/OFF (필터와
            무관하게 항상 동작, 메모에 안 쌓임)
          </li>
          <li>"3745 완료" / "3745 체크" → 3745 항목 체크 + 받아쓰기 한 줄("3745 완료") — 호출어 없이, 필터 무관</li>
          <li>"3745 취소" / "3745 해제" → 체크 해제 (받아쓰기에는 안 남음)</li>
          <li>"3745 1624" / "3745 임신" → 받아쓰기 한 줄 추가 + 3745 미완료 항목 자동 체크</li>
          <li>"9104 임신" / "4496 1646 sf" / "1234 공태 피지" → 🎙 전부 받아쓰기에서는 받아쓰기 한 줄 (자동 스크롤), 기본 필터에서는 기록·감정·수정 명령어가 있어야 저장</li>
          <li>"다음 페이지" / "이전 페이지" → 쪽 이동</li>
          <li>"방금 삭제" / "마지막 삭제" / "지워" → 마지막 받아쓰기 줄 삭제</li>
          <li>"화면 숨겨" / "화면 켜" → 안경 화면 숨김 / 표시</li>
          <li>"되돌리기" / "방금 취소" → 방금 체크한 항목 되돌리기</li>
          <li>
            <b>"피클로 보내"</b> / <b>"피클 보내"</b> / <b>"메모 보내"</b> / <b>"기록 보내"</b> / <b>"공유해"</b> /{" "}
            <b>"저장하고 보내"</b> → 받아쓴 메모 전부를 클립보드에 복사하고 피클로 보내기(공유 시트)를 바로 띄움 —
            메모는 지워지지 않음(전송 확인 후 "새로 시작"). 메모가 없으면 "보낼 메모가 없습니다".
          </li>
          <li>
            <b>"새로 시작"</b> / <b>"전체 삭제"</b> / <b>"모두 지워"</b> / <b>"다 지워"</b> / <b>"화면 비워"</b> /{" "}
            <b>"메모 비워"</b> / <b>"초기화"</b> → 체크리스트·현장 기록·🗒 메모를 모두 비우고 안경에 "✓ 화면 비움 · 새로 시작"을 2초
            띄운 뒤 백지로 (🔍 조회 내역은 유지 · 필터·받아쓰기 ON/OFF와 무관하게 동작, 기록에 안 쌓임)
          </li>
          <li>
            <b>🔍 조회 내역</b> (v1.6.0): <b>"조회 3157"</b>·<b>"3157번"</b>·<b>"다솜목장 4496"</b>처럼 안경이나 폰에서 개체를 조회할 때마다
            시간·농장·번호·상태·KPN 요약이 폰의 <b>🔍 조회 내역</b>에 따로 쌓입니다. 줄을 누르면 안경에 다시 띄우고, <b>복사</b> 버튼으로
            한 건씩 복사, <b>내역 전체 복사</b>·<b>내역 지우기</b> 가능 (현장 기록·메모와 섞이지 않음).
          </li>
          <li>
            <b>"방금 삭제"</b> / <b>"마지막 삭제"</b> / <b>"지워"</b> → 방금 저장한 현장 기록 또는 메모 중 가장 최근 줄 삭제
          </li>
          <li>
            <b>"스크롤 멈춰"</b> / <b>"스크롤 꺼"</b> → 자동 스크롤 멈춤 · <b>"스크롤 켜"</b> → 다시 켬 ·{" "}
            <b>"다음"</b> → 한 줄 내려서 다음으로 · <b>"다시 처음"</b> / <b>"처음으로"</b> → 맨 처음으로
          </li>
          <li>
            <b>개체 이력 조회</b>: <b>"조회 3157"</b> / <b>"3157 조회"</b> / <b>"이력 3157"</b> / <b>"3157 이력"</b> /{" "}
            <b>"3157번"</b> / <b>"소 3157"</b> / <b>"다솜목장 4496"</b>(농장명) → 안경에 이력 표시 (마지막 수정일·경과일·차수 · KPN·감정 ·
            특이사항). <b>v1.4.1</b> 음성인식이 <b>"조회"</b>를 <b>"좋해"</b>처럼 잘못 들어도 조회됩니다(<b>"8787 좋해"</b> · <b>"좋해 3745"</b> · <b>"3745 조해/조희/조혜/조에/조웨"</b> · <b>"이녁/이려 3745"</b>). 이력 DB가 있고 체크리스트에 없는 번호면 <b>"3157"</b>만 말해도 조회. 여러 농장에 같은 번호가 있으면 2~4건을
            각 2줄로 요약하고, 없으면 "등록된 개체 없음", DB가 없으면 "이력 DB 없음 · 폰에서 파일 불러오기". 이력 화면에서{" "}
            <b>한 번 탭</b> 또는 <b>"닫아"</b> / <b>"목록"</b> / <b>"체크리스트"</b> / <b>"복귀"</b> → 보드로 복귀
          </li>
        </ul>
        <h2>📄 긴 글 · 피클 답변</h2>
        <ul>
          <li>피클 채팅 답변을 복사해 <b>📄 긴 글</b> 카드에 붙여넣고 <b>안경으로 보내기</b> → 안경에 줄바꿈 그대로 띄우고 한 화면(기본 7줄)을 넘으면 자동 스크롤로 끝까지 보여 줍니다</li>
          <li>머리글은 <b>📄 제목 [2/5]</b> · 안경 한 번 탭 또는 <b>"닫아"</b>로 닫고 체크리스트로 복귀</li>
        </ul>
        <p className="muted small">
          안경 화면은 시간이 지나도 사라지지 않고, 다른 앱이 화면을 가져가면 2초 뒤 다시 띄웁니다.
        </p>
      </section>

      {toast ? (
        <div className="toast" role="status">
          {toast}
        </div>
      ) : null}
    </div>
  )
}
