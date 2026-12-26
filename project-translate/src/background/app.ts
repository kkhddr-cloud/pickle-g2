/**
 * 피클 G2 실시간 번역 — background layer (always-on JSContext).
 *
 *  - Subscribes to the cloud's live translation stream
 *    (session.translation.to / fromTo) for the chosen language pair.
 *  - Streams interim results (`isFinal: false`) to the Even Realities G2
 *    display as they arrive, and keeps finalized lines in a history.
 *  - The glasses get ONE text element (id "tr") that shows the recent final
 *    lines plus the line being streamed right now; `textWindow: "end"` keeps
 *    the newest text at the bottom of the box.
 *  - Glasses touch: single_tap = 원문 함께 보기, long_press = 일시정지/재개,
 *    double_tap = 화면·로그 비우기.
 *  - Talks to the on-demand UI WebView over `session.ui` (typed channels).
 *
 * Background runtime is a bare JS engine: no DOM, no Node APIs. Only
 * ECMAScript + the documented session.* modules are used here.
 */

import type {
  RenderElement,
  RenderResult,
  TranscriptionLanguage,
  TranslationData,
  TypedMiniappSession,
} from "@mentra/miniapp/background"
import type {
  AppState,
  Channels,
  DisplayDiagnostics,
  Settings,
  SourceLang,
  TargetLang,
  TranslationLine,
} from "../shared/channels"

const STORAGE_KEY = "pickleTranslate.state.v1"
const MAX_HISTORY = 100
/** How many finalized lines the glasses board keeps room for. */
const GLASS_BLOCKS = 4

const DEFAULT_SETTINGS: Settings = {
  sourceLang: "auto",
  targetLang: "ko",
  showOriginal: true,
  paused: false,
}

/** Settings code → canonical BCP-47 tag the SDK validates and the cloud streams on. */
const LANG_TAG: Record<Exclude<SourceLang, "auto">, TranscriptionLanguage> = {
  en: "en-US",
  ja: "ja-JP",
  zh: "zh-CN",
  es: "es-ES",
  ko: "ko-KR",
}

const LANG_LABEL: Record<string, string> = {
  auto: "자동",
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

function defaultSettings(): Settings {
  return {...DEFAULT_SETTINGS}
}

function freshState(): AppState {
  return {
    settings: defaultSettings(),
    history: [],
    liveLine: "",
    liveOriginal: "",
    subscription: "",
    updatedAt: Date.now(),
  }
}

let state: AppState = freshState()
let session: TypedMiniappSession<Channels> | null = null
let stateReady: Promise<void> = Promise.resolve()

// Layout (raw device px). Even Realities G2 = 576 x 288.
let canvasW = 576
let canvasH = 288

let retryCount = 0
let retryTimer: ReturnType<typeof setTimeout> | null = null

/** Single text element that carries the translation board. */
const TEXT_ID = "tr"

function newId(prefix = ""): string {
  try {
    const c = (globalThis as {crypto?: {randomUUID?: () => string}}).crypto
    if (c && typeof c.randomUUID === "function") {
      return prefix + c.randomUUID().slice(0, 8)
    }
  } catch {
    // fall through
  }
  return prefix + Math.random().toString(36).slice(2, 10)
}

function shortLabel(text: string): string {
  const t = text.trim()
  return t.length > 18 ? `${t.slice(0, 18)}…` : t
}

function cloneState(): AppState {
  const snap = JSON.parse(JSON.stringify(state)) as AppState
  snap.subscription = describeSubscription()
  return snap
}

// ---------------------------------------------------------------------------
// Layout & metrics
// ---------------------------------------------------------------------------

function updateLayout(s: TypedMiniappSession<Channels>): void {
  const d = s.capabilities?.display
  canvasW = Number(d?.width) || Number(d?.resolution?.width) || 576
  canvasH = Number(d?.height) || Number(d?.resolution?.height) || 288
}

/** Glasses typography from the canvas size: rows that fit and em per row. */
interface TextMetrics {
  emPerRow: number
  maxRows: number
  fontPx: number
}

function textMetrics(): TextMetrics {
  const fontPx = Math.max(12, Math.round(canvasH * 0.105)) // 30 on 288
  const rowPx = Math.round(fontPx * 1.22) // 37 on 288
  const maxRows = Math.max(2, Math.floor((canvasH - 12) / rowPx)) // 7 on 288
  const emPerRow = Math.max(8, Math.floor((canvasW - 16) / fontPx)) // 18 on 576
  return {emPerRow, maxRows, fontPx}
}

// ---------------------------------------------------------------------------
// Display status (capabilities + last render result) → UI badge
// ---------------------------------------------------------------------------

interface DisplayShape {
  width: number
  height: number
  canPosition?: boolean
  maxTextElements?: number
}

function readDisplayShape(s: TypedMiniappSession<Channels> | null): DisplayShape | null {
  const d = s?.capabilities?.display
  if (!d) return null
  return {
    width: Number(d.width) || Number(d.resolution?.width) || canvasW,
    height: Number(d.height) || Number(d.resolution?.height) || canvasH,
    canPosition: d.canPosition === undefined ? undefined : d.canPosition === true,
    maxTextElements: typeof d.maxTextElements === "number" ? d.maxTextElements : undefined,
  }
}

function describeDisplay(): string {
  const s = session
  const shape = readDisplayShape(s)
  const diag = state.displayDiag
  if (!shape) {
    if (!s || s.capabilities == null) return "안경: 미연결"
    return `안경: 화면 정보 없음 · ${canvasW}×${canvasH} 가정`
  }
  let out = `안경: ${shape.width}×${shape.height}`
  if (shape.canPosition === false) out += " · 위치지정 불가"
  if (diag?.status === "blocked") {
    out += ` · blocked${diag.reason ? `: ${diag.reason}` : ""}`
  } else if (diag?.status === "displayed") {
    out += " · displayed"
  } else if (diag?.status === "cleared") {
    out += " · cleared"
  }
  if (diag?.degraded) out += " · degraded"
  if (diag?.dropped && diag.dropped.length > 0) out += ` · dropped(${diag.dropped.join(",")})`
  return out
}

function recordDisplayResult(result: RenderResult | null, cleared: boolean, error?: unknown): void {
  const shape = readDisplayShape(session)
  let status: DisplayDiagnostics["status"] | undefined
  if (result) {
    status = result.status === "blocked" ? "blocked" : cleared ? "cleared" : "displayed"
  } else if (error) {
    status = "blocked"
  }
  const decl: DisplayDiagnostics = {
    ready: !!shape,
    width: shape?.width,
    height: shape?.height,
    canPosition: shape?.canPosition,
    maxTextElements: shape?.maxTextElements,
    status,
    reason: error instanceof Error ? error.message : result?.reason,
    degraded: result?.degraded === true,
    dropped: Array.isArray(result?.dropped) && result.dropped.length > 0 ? result.dropped.slice(0, 8) : undefined,
    at: Date.now(),
  }
  state.displayDiag = decl
  state.displayDebug = describeDisplay()
}

// ---------------------------------------------------------------------------
// Glasses text composition
// ---------------------------------------------------------------------------

/** Korean glyph = 1em, ASCII ≈ 0.55em. */
function charEm(ch: string): number {
  return ch.charCodeAt(0) < 0x80 ? 0.55 : 1
}

function emWidth(text: string): number {
  let em = 0
  for (const ch of text) em += charEm(ch)
  return em
}

/** Word-wrap text into rows that each fit `emPerRow`. */
function wrapRows(text: string, emPerRow: number): string[] {
  const out: string[] = []
  for (const para of text.replace(/\r/g, "").split("\n")) {
    const words = para.split(/\s+/).filter(Boolean)
    if (words.length === 0) {
      out.push("")
      continue
    }
    let row = ""
    let rowEm = 0
    for (const word of words) {
      const wEm = emWidth(word)
      const spaceEm = row ? 0.55 : 0
      if (row && rowEm + spaceEm + wEm > emPerRow) {
        out.push(row)
        row = word
        rowEm = wEm
      } else {
        row = row ? `${row} ${word}` : word
        rowEm += spaceEm + wEm
      }
      // One word longer than a row (URL, long compound): split it by character.
      while (rowEm > emPerRow && row.length > 1) {
        let taken = ""
        let tEm = 0
        for (const ch of row) {
          if (tEm + charEm(ch) > emPerRow) break
          taken += ch
          tEm += charEm(ch)
        }
        if (!taken) break
        out.push(taken)
        row = row.slice(taken.length)
        rowEm = emWidth(row)
      }
    }
    if (row) out.push(row)
  }
  return out
}

/**
 * Rows for one entry: `원문\n→ 번역` when the original is shown, else just
 * the translation. When the provider sent no original, only the translation
 * is drawn.
 */
function entryRows(original: string, translated: string, showOriginal: boolean, emPerRow: number): string[] {
  const orig = original.trim()
  const tr = translated.trim()
  const rows: string[] = []
  const withOriginal = showOriginal && orig !== ""
  if (withOriginal) rows.push(...wrapRows(orig, emPerRow))
  if (tr) rows.push(...wrapRows(withOriginal ? `→ ${tr}` : tr, emPerRow))
  return rows
}

/** Chronological rows for the board: recent final lines, then the live line. */
function boardRows(emPerRow: number, maxRows: number): string[] {
  const showOriginal = state.settings.showOriginal
  const all: string[] = []
  for (const h of state.history.slice(-GLASS_BLOCKS)) {
    all.push(...entryRows(h.original, h.translated, showOriginal, emPerRow))
  }
  if (state.liveLine || state.liveOriginal) {
    all.push(...entryRows(state.liveOriginal, state.liveLine || state.liveOriginal, showOriginal, emPerRow))
  }
  return all.slice(-maxRows)
}

const PAUSE_ROW = "⏸ 일시정지 · 길게 눌러 재개"

/** The whole glasses text; always non-empty (idle and paused get a status row). */
function composeGlassesText(): string {
  const m = textMetrics()
  const rows = boardRows(m.emPerRow, m.maxRows)
  if (state.settings.paused) {
    return [...rows, PAUSE_ROW].slice(-m.maxRows).join("\n")
  }
  if (rows.length === 0) {
    const st = state.settings
    return `🎧 듣는 중… ${LANG_LABEL[st.sourceLang]} → ${LANG_LABEL[st.targetLang]}`
  }
  return rows.join("\n")
}

function scheduleRetry(): void {
  if (retryCount >= 12) return
  retryCount += 1
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = setTimeout(() => {
    retryTimer = null
    void renderGlasses()
  }, 2000)
}

function cancelScheduledRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

async function renderGlasses(notifyUi = true): Promise<void> {
  const s = session
  if (!s) return

  updateLayout(s)

  const text = composeGlassesText()
  const board: RenderElement = {
    type: "text",
    id: TEXT_ID,
    box: {x: 8, y: 6, w: canvasW - 16, h: canvasH - 12},
    text,
    style: {textWindow: "end", breakMode: "word", overflow: "ellipsis"},
  }

  try {
    const result = await s.display.render([board])
    recordDisplayResult(result, false)
    if (result.status === "blocked") {
      // Another miniapp owns the display right now — try again shortly.
      scheduleRetry()
    } else {
      retryCount = 0
      cancelScheduledRetry()
    }
  } catch (err) {
    console.warn("[pickle-translate] display.render failed", err)
    recordDisplayResult(null, false, err)
    scheduleRetry()
  }
  if (notifyUi) pushState()
}

// ---------------------------------------------------------------------------
// State persistence / sync
// ---------------------------------------------------------------------------

async function persist(): Promise<void> {
  const s = session
  if (!s) return
  state.updatedAt = Date.now()
  try {
    await s.storage.set(
      STORAGE_KEY,
      JSON.stringify({settings: state.settings, history: state.history, updatedAt: state.updatedAt}),
    )
  } catch (err) {
    console.warn("[pickle-translate] storage.set failed", err)
  }
}

function pushState(): void {
  const s = session
  if (!s) return
  try {
    if (s.ui.isOpen()) s.ui.send("state", cloneState())
  } catch {
    // no WebView bound
  }
}

async function sync(rerender = true): Promise<AppState> {
  if (rerender) await renderGlasses(false)
  await persist()
  pushState()
  return cloneState()
}

function sanitizeSettings(value: unknown): Settings {
  const v = (value && typeof value === "object" ? value : {}) as Partial<Settings>
  const src = v.sourceLang
  const sourceLang: SourceLang =
    src === "en" || src === "ja" || src === "zh" || src === "es" || src === "ko" || src === "auto"
      ? src
      : DEFAULT_SETTINGS.sourceLang
  const tgt = v.targetLang
  const targetLang: TargetLang = tgt === "en" || tgt === "ja" || tgt === "zh" || tgt === "ko" ? tgt : DEFAULT_SETTINGS.targetLang
  return {
    sourceLang,
    targetLang,
    showOriginal: typeof v.showOriginal === "boolean" ? v.showOriginal : DEFAULT_SETTINGS.showOriginal,
    paused: typeof v.paused === "boolean" ? v.paused : DEFAULT_SETTINGS.paused,
  }
}

function sanitizeHistory(value: unknown): TranslationLine[] {
  if (!Array.isArray(value)) return []
  const out: TranslationLine[] = []
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue
    const h = raw as Partial<TranslationLine>
    const translated = typeof h.translated === "string" ? h.translated.trim() : ""
    const original = typeof h.original === "string" ? h.original.trim() : ""
    if (!translated && !original) continue
    out.push({
      id: typeof h.id === "string" && h.id ? h.id : newId("t"),
      original,
      translated: translated || original,
      sourceLanguage: typeof h.sourceLanguage === "string" ? h.sourceLanguage : "",
      targetLanguage: typeof h.targetLanguage === "string" ? h.targetLanguage : "",
      ts: typeof h.ts === "number" && h.ts > 0 ? h.ts : Date.now(),
    })
  }
  return out.slice(-MAX_HISTORY)
}

async function loadState(s: TypedMiniappSession<Channels>): Promise<void> {
  try {
    const raw = await s.storage.get(STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw) as Partial<AppState>
    state = {
      settings: sanitizeSettings(parsed.settings),
      history: sanitizeHistory(parsed.history),
      liveLine: "",
      liveOriginal: "",
      subscription: "",
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    }
  } catch (err) {
    console.warn("[pickle-translate] loadState failed, starting fresh", err)
    state = freshState()
  }
}

// ---------------------------------------------------------------------------
// Translation subscription (session.translation)
// ---------------------------------------------------------------------------

let translationUnsub: (() => void) | null = null
/** The pair currently subscribed on the wire, e.g. "auto>ko-KR" ("" = none). */
let subscribedKey = ""

function wantedSubscriptionKey(): string {
  const st = state.settings
  if (st.paused) return ""
  return `${st.sourceLang}>${LANG_TAG[st.targetLang]}`
}

function stopTranslation(): void {
  if (translationUnsub) {
    try {
      translationUnsub()
    } catch {
      // already torn down
    }
    translationUnsub = null
  }
  subscribedKey = ""
}

/**
 * Keep exactly one subscription alive: none while paused, `to(target)` when
 * the source language is auto-detected, `fromTo(source, target)` for a fixed
 * source. Settings changes re-subscribe.
 */
function updateTranslationSubscription(s: TypedMiniappSession<Channels>): void {
  const key = wantedSubscriptionKey()
  if (key === subscribedKey) return
  stopTranslation()
  if (!key) return

  const st = state.settings
  const target = LANG_TAG[st.targetLang]
  const handler = (data: TranslationData): void => {
    void handleTranslation(data).catch((err) => {
      console.warn("[pickle-translate] translation handler failed", err)
    })
  }
  try {
    translationUnsub =
      st.sourceLang === "auto"
        ? s.translation.to(target, handler)
        : s.translation.fromTo(LANG_TAG[st.sourceLang], target, handler)
    subscribedKey = key
  } catch (err) {
    console.warn("[pickle-translate] translation subscription failed", err)
    translationUnsub = null
    subscribedKey = ""
  }
}

function describeSubscription(): string {
  const st = state.settings
  const dir = `${LANG_LABEL[st.sourceLang]} → ${LANG_LABEL[st.targetLang]}`
  if (st.paused) return `⏸ 일시정지 · ${dir}`
  return `● 번역 중 · ${dir}`
}

async function handleTranslation(data: TranslationData): Promise<void> {
  await stateReady
  if (!data || state.settings.paused) return
  const translated = (data.text || "").trim()
  const original = (data.originalText || "").trim()
  if (!translated && !original) return

  if (data.isFinal === false) {
    // Interim result → stream to the glasses as the line being spoken now.
    state.liveLine = translated
    state.liveOriginal = original
    state.lastEvent = `듣는 중… ${shortLabel(translated || original)}`
    await renderGlasses(true)
    return
  }

  // Final result → into the history, live line cleared.
  state.liveLine = ""
  state.liveOriginal = ""
  const entry: TranslationLine = {
    id: newId("t"),
    original,
    translated: translated || original,
    sourceLanguage: typeof data.sourceLanguage === "string" ? data.sourceLanguage : "",
    targetLanguage:
      typeof data.targetLanguage === "string" && data.targetLanguage
        ? data.targetLanguage
        : LANG_TAG[state.settings.targetLang],
    ts: Date.now(),
  }
  state.history.push(entry)
  if (state.history.length > MAX_HISTORY) state.history = state.history.slice(state.history.length - MAX_HISTORY)
  state.lastEvent = `번역: ${shortLabel(entry.translated)}`
  await persist()
  await renderGlasses(true)
}

// ---------------------------------------------------------------------------
// Actions (glasses gestures + UI RPC)
// ---------------------------------------------------------------------------

async function togglePaused(): Promise<AppState> {
  state.settings.paused = !state.settings.paused
  if (state.settings.paused) {
    state.liveLine = ""
    state.liveOriginal = ""
    state.lastEvent = "일시정지 — 길게 눌러 재개"
  } else {
    state.lastEvent = "다시 듣는 중"
  }
  if (session) updateTranslationSubscription(session)
  return sync(true)
}

async function toggleShowOriginal(): Promise<AppState> {
  state.settings.showOriginal = !state.settings.showOriginal
  state.lastEvent = state.settings.showOriginal ? "원문 함께 보기 ON" : "원문 함께 보기 OFF"
  return sync(true)
}

async function clearHistory(): Promise<AppState> {
  const had = state.history.length > 0 || state.liveLine !== "" || state.liveOriginal !== ""
  state.history = []
  state.liveLine = ""
  state.liveOriginal = ""
  state.lastEvent = had ? "기록을 비웠습니다" : "비울 기록이 없습니다"
  return sync(true)
}

// ---------------------------------------------------------------------------
// UI RPC plumbing
// ---------------------------------------------------------------------------

function registerUi(s: TypedMiniappSession<Channels>): void {
  s.ui.onOpen(() => {
    void stateReady.then(() => {
      try {
        s.ui.send("state", cloneState())
      } catch {
        // WebView just closed
      }
    })
  })

  s.ui.handle("getState", async () => {
    await stateReady
    return cloneState()
  })

  s.ui.handle("setSettings", async ({settings}) => {
    await stateReady
    const wasPaused = state.settings.paused
    state.settings = sanitizeSettings(settings)
    if (state.settings.paused && !wasPaused) {
      state.liveLine = ""
      state.liveOriginal = ""
    }
    updateTranslationSubscription(s)
    return sync()
  })

  s.ui.handle("togglePause", async () => {
    await stateReady
    return togglePaused()
  })

  s.ui.handle("toggleShowOriginal", async () => {
    await stateReady
    return toggleShowOriginal()
  })

  s.ui.handle("clearHistory", async () => {
    await stateReady
    return clearHistory()
  })

  s.ui.handle("rerender", async () => {
    await stateReady
    retryCount = 0
    cancelScheduledRetry()
    updateLayout(s)
    return sync()
  })
}

// ---------------------------------------------------------------------------
// Startup (also called by the smoke test with a fake session)
// ---------------------------------------------------------------------------

export async function startMiniapp(s: TypedMiniappSession<Channels>): Promise<void> {
  session = s
  updateLayout(s)

  // Register UI handlers before any await, as the SDK advises.
  registerUi(s)

  // Glasses input: touch gestures and (optional) button.
  s.input.onTouch((touch) => {
    const kind = touch && typeof touch.kind === "string" ? touch.kind : ""
    if (kind === "single_tap") void toggleShowOriginal()
    else if (kind === "long_press") void togglePaused()
    else if (kind === "double_tap") void clearHistory()
  })

  s.input.onButtonPress((press) => {
    if (press && press.pressType === "long") void togglePaused()
    else void toggleShowOriginal()
  })

  // Lifecycle
  s.on("ready", () => {
    updateLayout(s)
    void stateReady.then(() => renderGlasses())
  })

  // Capabilities (display width/height) often arrive on "ready" or later:
  // whenever they change, re-layout and re-render.
  s.on("capabilities", () => {
    updateLayout(s)
    void stateReady.then(() => renderGlasses())
  })

  s.on("visibility", (v) => {
    if (v === "foreground") void stateReady.then(() => renderGlasses())
  })

  stateReady = loadState(s)
  await stateReady
  updateTranslationSubscription(s)
  await renderGlasses()
}

/** Test hook: the current state snapshot (same shape the UI receives). */
export function getStateForTest(): AppState {
  return cloneState()
}

/** Test hook: the row label for a wire language tag. */
export function languageLabelForTest(code: string): string {
  return langLabel(code)
}
