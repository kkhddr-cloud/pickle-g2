import {useEffect, useRef, useState} from "react"
import type {AppState, Settings} from "../shared/channels"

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

export function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pasteTitle, setPasteTitle] = useState("")
  const [pasteText, setPasteText] = useState("")
  const [confirmClear, setConfirmClear] = useState(false)
  const [confirmClearNotes, setConfirmClearNotes] = useState(false)
  const [newKeyword, setNewKeyword] = useState("")
  const [newApp, setNewApp] = useState("")
  const [showSettings, setShowSettings] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState("")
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
  const mode = s.mode === "dictate" ? "dictate" : "checklist"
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

  const updateSettings = (patch: Partial<Settings>): void => {
    void run(mentra.request("setSettings", {settings: {...s.settings, ...patch}}))
  }

  const switchMode = async (next: "checklist" | "dictate"): Promise<void> => {
    if (mode === next) return
    setEditingId(null)
    setEditText("")
    setConfirmClear(false)
    setConfirmClearNotes(false)
    await run(mentra.request("setMode", {mode: next}))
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
    await run(mentra.request("updateNote", {id, text: t}))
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
    (mode === "dictate"
      ? '말하면 받아씁니다 · "방금 삭제" · "기록 끝"으로 체크리스트 복귀'
      : '말해보세요: "3745 완료" · "3745 취소" · "기록 시작"')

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
          {mode === "dictate" ? (
            <span className="pill count">
              받아쓰기 {notes.length}줄 · {notesPage + 1}/{notesPages}쪽
            </span>
          ) : (
            <span className="pill count">
              {s.page + 1}/{pages}쪽 · ✓ {done}/{total}
            </span>
          )}
        </div>
        <div className={`voice-line ${s.settings.voiceControl ? "" : "off"}`}>
          <span className="mic">🎤</span>
          <span className="voice-text">
            {s.settings.voiceControl ? voiceHint : "음성 체크 꺼짐 (설정에서 켜기)"}
          </span>
        </div>
      </header>

      {/* ── 2탭 전환: 체크리스트 / 현장 받아쓰기 ────────────────── */}
      <div className="tabs" role="tablist" aria-label="모드">
        <button
          type="button"
          role="tab"
          aria-selected={mode === "checklist"}
          className={`tab ${mode === "checklist" ? "active" : ""}`}
          onClick={() => void switchMode("checklist")}
        >
          체크리스트
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "dictate"}
          className={`tab ${mode === "dictate" ? "active" : ""}`}
          onClick={() => void switchMode("dictate")}
        >
          🎙️ 현장 받아쓰기
        </button>
      </div>

      {error ? <div className="error">오류: {error}</div> : null}

      {mode === "dictate" ? (
        <>
          {/* ── 현장 받아쓰기 ─────────────────────────────────── */}
          <section className="card">
            <div className="card-head">
              <h2>현장 받아쓰기</h2>
              <span className="muted small">{notes.length}줄</span>
            </div>

            {!s.settings.voiceControl ? (
              <div className="error warn">
                음성 받아쓰기가 꺼져 있어요.{" "}
                <button type="button" className="btn small-btn" onClick={() => updateSettings({voiceControl: true})}>
                  음성 켜기
                </button>
              </div>
            ) : null}

            <div className="big-actions">
              <button type="button" className="btn primary big" onClick={() => void copyAll()}>
                전체 복사
              </button>
              <button type="button" className="btn big share" onClick={() => void shareAll()}>
                피클로 공유
              </button>
            </div>

            {notes.length === 0 ? (
              <p className="muted">
                안경 보고 말하면 한 줄씩 받아씁니다.
                <br />
                예: "여성일 3745 1624", "4496 1646 sf", "9104 임신"
              </p>
            ) : (
              <div className="items">
                {notes.map((n) => (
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
                          <span className="text">{n.text}</span>
                          <span className="note-time">{formatTime(n.ts)}</span>
                        </button>
                        <button
                          type="button"
                          className="item-del"
                          aria-label="이 받아쓰기 지우기"
                          onClick={() => void removeNote(n.id)}
                        >
                          ✕
                        </button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}

            {notesPages > 1 ? (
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
              <button type="button" className="btn" onClick={() => void toggleVisible()}>
                {s.visible ? "안경 화면 숨기기" : "안경에 다시 표시"}
              </button>
              <button
                type="button"
                className={`btn ${confirmClearNotes ? "danger" : "ghost"}`}
                onClick={onClearNotes}
              >
                {confirmClearNotes ? "정말 모두 비우기" : "모두 비우기"}
              </button>
            </div>
          </section>

          {/* ── 음성 예시 ─────────────────────────────────────── */}
          <section className="card help">
            <h2>음성 예시 (안경 마이크)</h2>
            <ul>
              <li>"여성일 3745 1624" → 그대로 한 줄</li>
              <li>"4496 1646 sf" → 그대로 한 줄</li>
              <li>"9104 임신" → 그대로 한 줄</li>
              <li>"1234 공태 피지" → 그대로 한 줄</li>
              <li>"방금 삭제" / "마지막 삭제" / "지워" → 마지막 줄 삭제</li>
              <li>"기록 끝" / "체크 모드" / "체크리스트" → 체크리스트로 복귀</li>
            </ul>
            <p className="muted small">
              시작: <b>"기록 시작"</b> · <b>"받아쓰기"</b> · <b>"메모 시작"</b>. 받아쓰기 중 안경: 위/아래
              스와이프=페이지, 두 번 탭=마지막 줄 삭제, 길게=화면 숨김/표시. 숫자는 "3 7 4 5" → "3745",
              "삼칠사오" → "3745"로 정리됩니다.
            </p>
          </section>
        </>
      ) : (
        <>
          {/* ── 현재 목록 ─────────────────────────────────────────── */}
          <section className="card">
            <div className="card-head">
              <h2>{s.title || "현재 목록"}</h2>
              <span className="muted small">
                {s.sourceId && s.sourceId.indexOf("notif:") === 0 ? "알림에서 고정" : "붙여넣은 목록"}
              </span>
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

          {/* ── 붙여넣기 ─────────────────────────────────────────── */}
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

          {/* ── 최근 알림 ─────────────────────────────────────────── */}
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

          {/* ── 설정 ─────────────────────────────────────────────── */}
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
                  안경 마이크에 대고 <b>"3745 완료"</b>, <b>"3745 취소"</b>, <b>"기록 시작"</b> 후 받아쓰기,
                  <b>"기록 끝"</b>, <b>"다음 페이지"</b>, <b>"화면 숨겨"</b>, <b>"되돌리기"</b>처럼 말합니다.
                </p>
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

          {/* ── 안경 조작 도움말 ─────────────────────────────────── */}
          <section className="card help">
            <h2>안경 조작법 (G2)</h2>
            <ul>
              <li>위로 스와이프 → 다음 페이지</li>
              <li>아래로 스와이프 → 이전 페이지</li>
              <li>한 번 탭 → 지금 페이지의 첫 미완료 항목 완료(✓)</li>
              <li>두 번 탭 → 방금 완료한 항목 되돌리기</li>
              <li>길게 누르기 → 안경 화면 표시 ↔ 숨김</li>
              <li>세 번 탭 → 첫 페이지로</li>
              <li>버튼이 있는 안경: 짧게 → 다음 페이지 / 길게 → 표시 전환</li>
            </ul>
            <h2>음성 명령 (안경 마이크)</h2>
            <ul>
              <li>"3745 완료" → 3745 항목 체크 ("체크", "끝", "됐어", "오케이", "확인"도 같은 뜻)</li>
              <li>"3745 3746 완료" → 여러 개 한 번에 체크</li>
              <li>"3745 취소" → 체크 해제 ("해제", "되돌려", "아니"도 같은 뜻)</li>
              <li>"기록 시작" / "받아쓰기" / "메모 시작" → 현장 받아쓰기 모드</li>
              <li>"다음 페이지" / "이전 페이지" → 쪽 이동 ("다음 쪽", "이전 쪽")</li>
              <li>"화면 숨겨" / "화면 켜" → 안경 화면 숨김 / 표시</li>
              <li>"되돌리기" / "방금 취소" → 방금 체크한 항목 되돌리기</li>
            </ul>
            <p className="muted small">
              안경 화면은 시간이 지나도 사라지지 않고, 다른 앱이 화면을 가져가면 2초 뒤 다시 띄웁니다.
            </p>
          </section>
        </>
      )}

      {toast ? (
        <div className="toast" role="status">
          {toast}
        </div>
      ) : null}
    </div>
  )
}
