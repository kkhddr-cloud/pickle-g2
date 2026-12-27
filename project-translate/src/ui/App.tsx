import {useEffect, useRef, useState} from "react"
import type {AppState, ScreenRows, ScrollSpeed, Settings, SourceLang, TargetLang} from "../shared/channels"
import {SCREEN_ROWS_LABEL, SCREEN_ROWS_VALUES} from "../shared/scroll"

const SPEED_OPTIONS: Array<{value: ScrollSpeed; label: string}> = [
  {value: "slow", label: "느리게 4초"},
  {value: "normal", label: "보통 2.5초"},
  {value: "fast", label: "빠르게 1.5초"},
]

const SCREEN_OPTIONS: Array<{value: ScreenRows; label: string}> = SCREEN_ROWS_VALUES.map((v) => ({
  value: v,
  label: SCREEN_ROWS_LABEL[String(v)] || String(v),
}))

const SOURCE_OPTIONS: Array<{value: SourceLang; label: string}> = [
  {value: "auto", label: "자동 감지"},
  {value: "en", label: "영어"},
  {value: "ja", label: "일본어"},
  {value: "zh", label: "중국어"},
  {value: "es", label: "스페인어"},
  {value: "ko", label: "한국어"},
]

const TARGET_OPTIONS: Array<{value: TargetLang; label: string}> = [
  {value: "ko", label: "한국어"},
  {value: "en", label: "영어"},
  {value: "ja", label: "일본어"},
  {value: "zh", label: "중국어"},
]

const LANG_LABEL: Record<string, string> = {
  en: "영어",
  ja: "일본어",
  zh: "중국어",
  es: "스페인어",
  ko: "한국어",
}

function langLabel(code: string): string {
  const base = (code || "").split("-")[0].toLowerCase()
  return LANG_LABEL[base] || code || ""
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

export function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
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
          <h1>피클 G2 실시간 번역</h1>
        </header>
        <p className="muted center">불러오는 중…</p>
      </div>
    )
  }

  const s = state
  const settings = s.settings
  const history = s.history || []
  const recent = [...history].reverse()
  const live = s.liveLine || ""
  const liveOriginal = s.liveOriginal || ""
  const hasLive = live !== "" || liveOriginal !== ""
  const paused = settings.paused === true

  const displayDebug = s.displayDebug || "안경: 상태 확인 중"
  const badgeTone =
    displayDebug.indexOf("blocked") !== -1 || displayDebug.indexOf("오류") !== -1 || displayDebug.indexOf("실패") !== -1
      ? "bad"
      : displayDebug.indexOf("displayed") !== -1
        ? "ok"
        : displayDebug.indexOf("cleared") !== -1
          ? ""
          : "warn"

  const updateSettings = (patch: Partial<Settings>): void => {
    void run(mentra.request("setSettings", {settings: {...settings, ...patch}}))
  }

  const togglePause = (): void => {
    void run(mentra.request("togglePause", {}))
  }

  const forceRerender = (): void => {
    void run(mentra.request("rerender", {}))
  }

  // v1.2.0 — glasses auto-scroll; v1.3.0 — 한 화면 줄 수
  const autoScrollOn = settings.autoScroll !== false
  const scrollSpeed: ScrollSpeed = settings.scrollSpeed || "normal"
  const screenRows: ScreenRows = settings.screenRows || "auto"
  const stepScroll = (delta: number): void => {
    void run(mentra.request("scrollStep", {delta}))
  }

  const onClear = (): void => {
    if (history.length === 0 && !hasLive) {
      showToast("비울 기록이 없어요")
      return
    }
    if (!confirmClear) {
      setConfirmClear(true)
      setTimeout(() => setConfirmClear(false), 3000)
      return
    }
    setConfirmClear(false)
    void run(mentra.request("clearHistory", {})).then(() => showToast("기록을 비웠습니다"))
  }

  const hint =
    s.lastEvent ||
    (paused ? "일시정지 중 — 다시 시작을 누르면 듣기 시작합니다" : '안경 보고 말하면 실시간으로 번역됩니다')

  const sourceLabel = s.lastSource === "translation" ? "번역 스트림" : s.lastSource === "direct" ? "음성인식+직접번역" : "없음"

  return (
    <div className="app">
      <header className="topbar">
        <h1>피클 G2 실시간 번역</h1>
        <button type="button" className={`display-badge ${badgeTone}`} title="눌러서 안경에 다시 띄우기" onClick={forceRerender}>
          <span className="dot" />
          <span className="badge-text">{displayDebug}</span>
        </button>
        <div className="pills">
          <span className={`pill ${paused ? "off" : "on"}`}>{s.subscription || (paused ? "⏸ 일시정지" : "● 번역 중")}</span>
          <span
            className={`pill source ${s.lastSource === "translation" ? "stream" : s.lastSource === "direct" ? "direct" : "count"}`}
            title="최근 문장을 어떤 엔진에서 받았는지"
          >
            최근 수신: {sourceLabel}
          </span>
          <span className="pill count">기록 {history.length}줄</span>
        </div>
        <div className={`voice-line ${paused ? "off" : ""}`}>
          <span className="mic">{paused ? "⏸" : "🎤"}</span>
          <span className="voice-text">{hint}</span>
        </div>
      </header>

      {error ? <div className="error">오류: {error}</div> : null}

      {/* ── 1) 듣기 제어 ─────────────────────────────────────── */}
      <section className="card">
        <div className="big-actions">
          <button type="button" className={`btn big ${paused ? "primary" : "pause"}`} onClick={togglePause}>
            {paused ? "▶ 다시 시작" : "⏸ 일시정지"}
          </button>
          <button
            type="button"
            className={`btn big ${settings.showOriginal ? "toggle-on" : "ghost"}`}
            aria-pressed={settings.showOriginal}
            onClick={() => updateSettings({showOriginal: !settings.showOriginal})}
          >
            {settings.showOriginal ? "원문 함께 보기 ON" : "원문 함께 보기 OFF"}
          </button>
        </div>
        <div className="big-actions">
          <button
            type="button"
            className={`btn big ${settings.keepEnglishRaw ? "toggle-on" : "ghost"}`}
            aria-pressed={settings.keepEnglishRaw}
            onClick={() => updateSettings({keepEnglishRaw: !settings.keepEnglishRaw})}
          >
            {settings.keepEnglishRaw ? "영어는 원문 그대로 ON" : "영어는 원문 그대로 OFF"}
          </button>
        </div>
        <p className="muted small">
          안경 마이크로 들리는 말을 번역해 안경 화면에 바로 띄웁니다. 번역 스트림이 원문만 보내면 음성인식 문장을 직접
          번역해 채웁니다. 안경에서 <b>한 번 탭</b> = 원문 함께 보기,{" "}
          <b>길게 누르기</b> = 일시정지/재개, <b>두 번 탭</b> = 기록 비우기.
        </p>
        <p className="muted small">
          <b>영어는 원문 그대로</b>를 켜면 영어 문장은 번역하지 않고 영어 원문 그대로 보여 줍니다(기본은 영어도 도착어로
          번역).
        </p>
      </section>

      {/* ── 1.5) 안경 자동 스크롤 (v1.2.0) ─────────────────── */}
      <section className="card">
        <div className="card-head">
          <h2>🖱 안경 자동 스크롤</h2>
          <span className="muted small">
            {s.scroll
              ? s.scroll.overflow
                ? `안경 [${s.scroll.window}/${s.scroll.windows}] · ${s.scroll.rows}줄을 ${s.scroll.viewport}줄씩 (한 화면 ${s.scroll.viewport + 1}줄)`
                : `안경 1/1 · ${s.scroll.rows}줄 (한 화면에 다 보임 · 최대 ${s.scroll.viewport}줄)`
              : "안경에 표시할 내용 없음"}
          </span>
        </div>
        <div className="big-actions">
          <button
            type="button"
            className={`btn big ${autoScrollOn ? "toggle-on" : "ghost"}`}
            aria-pressed={autoScrollOn}
            onClick={() => updateSettings({autoScroll: !autoScrollOn})}
          >
            {autoScrollOn ? "🖱 자동 스크롤 ON" : "⏸ 자동 스크롤 OFF"}
          </button>
        </div>
        <div className="lang-chips" role="group" aria-label="한 화면 줄 수">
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
        <div className="lang-chips" role="group" aria-label="스크롤 속도">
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
        {s.scroll && s.scroll.overflow ? (
          <div className="actions">
            <button type="button" className="btn ghost small-btn" onClick={() => stepScroll(-1)}>
              ◀ 이전
            </button>
            <button type="button" className="btn ghost small-btn" onClick={() => stepScroll(1)}>
              다음 ▶
            </button>
          </div>
        ) : null}
        {s.scroll && s.scroll.visible.length > 0 ? (
          <pre className="glass-mini" aria-label="안경 지금 화면">
            {(s.scroll.overflow ? `[${s.scroll.window}/${s.scroll.windows}]\n` : "") + s.scroll.visible.join("\n")}
          </pre>
        ) : null}
        <p className="muted small">
          한 화면을 세로 전체(288px)로 꽉 채워 <b>기본 7줄</b> — 호스트가 실제 줄 수를 알려 주면 그 최대치를 쓰고, 폰에서{" "}
          <b>자동(최대) / 5줄 / 6줄 / 7줄 / 8줄</b>로 바로 조절할 수 있습니다. 번역·원문이 한 화면을 넘으면 안경이{" "}
          <b>한 줄씩 자동으로 스크롤</b>하며 전체 문장을 보여 줍니다 (끝에서 잠시 멈췄다가 처음으로 순환). 새 문장이
          시작되면 그 문장 첫 줄로 바로 이동합니다.
        </p>
      </section>

      {/* ── 2) 언어 선택 ─────────────────────────────────────── */}
      <section className="card">
        <div className="field">
          <div className="field-label">듣는 말 · 출발 언어</div>
          <div className="lang-chips" role="group" aria-label="출발 언어">
            {SOURCE_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                className={`fchip ${settings.sourceLang === o.value ? "on" : ""}`}
                aria-pressed={settings.sourceLang === o.value}
                onClick={() => updateSettings({sourceLang: o.value})}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
        <div className="field">
          <div className="field-label">보여 줄 말 · 도착 언어</div>
          <div className="lang-chips target" role="group" aria-label="도착 언어">
            {TARGET_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                className={`fchip ${settings.targetLang === o.value ? "on" : ""}`}
                aria-pressed={settings.targetLang === o.value}
                onClick={() => updateSettings({targetLang: o.value})}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
        <p className="muted small">
          출발 언어를 <b>자동 감지</b>로 두면 들리는 말의 언어를 알아서 판단합니다. 언어를 바꾸면 번역 구독만 새
          쌍으로 다시 연결하고, 이미 번역된 기록은 그대로 둡니다.
        </p>
      </section>

      {/* ── 3) 실시간 번역 로그 ───────────────────────────────── */}
      <section className="card">
        <div className="card-head">
          <h2>실시간 번역</h2>
          <span className="muted small">
            {history.length}줄 · 최신순{hasLive ? " · 듣는 중" : ""}
          </span>
        </div>

        {hasLive ? (
          <div className="live">
            <span className="live-tag">듣는 중…</span>
            {settings.showOriginal && liveOriginal ? <div className="live-original">{liveOriginal}</div> : null}
            <div className="live-text">
              {live ? (settings.showOriginal && liveOriginal ? `→ ${live}` : live) : liveOriginal}
            </div>
          </div>
        ) : null}

        {history.length === 0 && !hasLive ? (
          <p className="muted">
            {paused
              ? "일시정지 중입니다. 위의 다시 시작을 누르면 듣기 시작합니다."
              : "아직 번역된 말이 없어요. 안경 마이크로 외국어가 들리면 여기와 안경 화면에 바로 표시됩니다."}
          </p>
        ) : (
          <div className="items">
            {recent.map((h, i) => (
              <div className="item log" key={h.id}>
                <div className="log-body">
                  {h.original ? <div className="log-original">{h.original}</div> : null}
                  <div className="log-text">{h.original ? `→ ${h.translated}` : h.translated}</div>
                  <div className="log-meta">
                    {i === 0 ? <span className="note-new">최신</span> : null}
                    {h.sourceLanguage ? <span className="lang-tag">{langLabel(h.sourceLanguage)}</span> : null}
                    <span className="note-time">{formatTime(h.ts)}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="actions">
          <button type="button" className={`btn ${confirmClear ? "danger" : "ghost"}`} onClick={onClear}>
            {confirmClear ? "정말 기록 비우기" : "기록 비우기"}
          </button>
        </div>
      </section>

      {/* ── 4) 안경 화면 도움말 ───────────────────────────────── */}
      <section className="card help">
        <h2>안경 화면 (자동 스크롤 — v1.3.0)</h2>
        <ul>
          <li>최근 문장(직전 문장 + 지금 듣는/마지막 문장)을 안경 폭에 맞춰 줄바꿈해 보여 줍니다.</li>
          <li>한 화면에 기본 <b>7줄</b>(호스트가 알려 주는 최대치 또는 폰에서 고른 5~8줄) — 한 화면을 넘으면 첫 줄에 <b>[2/5]</b> 진행 표시가 붙고, 나머지 6줄씩 한 줄씩 <b>자동 스크롤</b>하며 전체 문장을 순서대로 보여 줍니다 (기본 2.5초 · 폰에서 느리게 4초 / 보통 2.5초 / 빠르게 1.5초 및 ON/OFF).</li>
          <li>
            원문 함께 보기가 켜져 있으면 <b>원문</b> 아래에 <b>→ 번역</b> 줄이 붙습니다.
          </li>
          <li>새 문장이 시작되면 그 문장의 첫 줄부터 보여 줍니다.</li>
          <li>아무 말도 없을 때는 “🎧 듣는 중…”과 언어 방향만 보입니다.</li>
          <li>일시정지 중에는 <b>⏸ 일시정지</b> 줄이 표시됩니다.</li>
        </ul>
        <h2>안경 조작 (G2)</h2>
        <ul>
          <li>한 번 탭 → 원문 함께 보기 ON/OFF</li>
          <li>길게 누르기 → 일시정지 / 재개</li>
          <li>두 번 탭 → 화면과 기록 비우기</li>
          <li>버튼이 있는 안경: 짧게 → 원문 함께 보기, 길게 → 일시정지 / 재개</li>
        </ul>
      </section>

      {toast ? (
        <div className="toast" role="status">
          {toast}
        </div>
      ) : null}
    </div>
  )
}
