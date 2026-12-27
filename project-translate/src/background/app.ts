/**
 * 피클 G2 실시간 번역 — background layer (always-on JSContext).
 *
 *  - Dual engine:
 *      1) the cloud's live translation stream (session.translation.to / fromTo)
 *         for the chosen language pair, used first whenever it delivers a
 *         real translation (different from the source text);
 *      2) a direct fallback: session.transcription.on(...) (or forLanguage)
 *         feeds the spoken sentence and, when the translation stream is silent
 *         or just passes the original through, the sentence is translated with
 *         `fetch` (Google translate gtx endpoint, MyMemory as fallback).
 *  - Streams interim results (`isFinal: false`, 450ms debounce → live subtitle)
 *    to the Even Realities G2 display as they arrive, and keeps finalized
 *    lines in a history (duplicate sentences suppressed).
 *  - The glasses get ONE text element (id "tr") that shows the recent final
 *    lines plus the line being streamed right now; `textWindow: "end"` keeps
 *    the newest text at the bottom of the box.
 *  - Glasses touch: single_tap = 원문 함께 보기, long_press = 일시정지/재개,
 *    double_tap = 화면·로그 비우기.
 *  - Talks to the on-demand UI WebView over `session.ui` (typed channels).
 *
 * Background runtime is a bare JS engine: no DOM, no Node APIs. Only
 * ECMAScript + the documented session.* modules + global fetch are used here.
 */

import type {
  RenderElement,
  RenderResult,
  TranscriptionData,
  TranscriptionLanguage,
  TranslationData,
  TypedMiniappSession,
} from "@mentra/miniapp/background"
import type {
  AppState,
  Channels,
  DisplayDiagnostics,
  ReceiveSource,
  ScrollState,
  Settings,
  SourceLang,
  TargetLang,
  TranslationLine,
} from "../shared/channels"
import {
  LINE_MAX_UNITS,
  MAX_SCREEN_ROWS,
  SCROLL_INTERVAL_MS,
  clampHostCapacity,
  normalizeScreenRows,
  normalizeScrollSpeed,
  resolveScreenRows,
  scrollInfoFor,
  scrollMaxRow,
  wrapText,
  type ScrollInfo,
} from "../shared/scroll"

const STORAGE_KEY = "pickleTranslate.state.v1"
const MAX_HISTORY = 100
/**
 * v1.3.0 — 한 화면 줄 수 최대화: the full canvas height is used and the row
 * count is not capped at 4 any more. Host `textLayout.tr.capacity` is used when
 * the host reports it; otherwise the G2 default is 7 rows in total (a `[w/n]`
 * progress row takes the first row while scrolling → 6 content rows).
 */
/** Row limit sent on the one-shot capacity probe (never clips the real frame). */
const CAPACITY_PROBE_MAX_LINES = MAX_SCREEN_ROWS
/** Full-height text box with a near-zero side margin (same as 체크리스트). */
const BOARD_BOX_X = 2
/** Recent finalized sentences kept on the glasses (previous context + current). */
const GLASS_BLOCKS = 4

/** Interim transcription debounce before a direct translation call (ms). */
const INTERIM_DEBOUNCE_MS = 450
/** Per-request timeout for the direct translation APIs (ms). */
const DIRECT_TIMEOUT_MS = 3000
/** Reuse a direct translation result for the same sentence within this window. */
const DIRECT_CACHE_TTL_MS = 15000
/** The same sentence seen again within this window is the same utterance → skip. */
const DEDUPE_WINDOW_MS = 8000
/** While the translation stream keeps delivering real translations, skip the direct engine. */
const GENUINE_HEALTH_MS = 6000

const DEFAULT_SETTINGS: Settings = {
  sourceLang: "auto",
  targetLang: "ko",
  showOriginal: true,
  paused: false,
  keepEnglishRaw: false,
  // v1.2.0: 한 화면을 넘으면 자동 스크롤(기본 켜짐 · 보통 2.5초).
  autoScroll: true,
  scrollSpeed: "normal",
  // v1.3.0: host capacity / 7 total rows by default; phone can pin 5/6/7/8.
  screenRows: "auto",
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
    lastSource: "",
    scroll: null,
    updatedAt: Date.now(),
  }
}

let state: AppState = freshState()
let session: TypedMiniappSession<Channels> | null = null
let stateReady: Promise<void> = Promise.resolve()

// Layout (raw device px). Even Realities G2 = 576 x 288.
let canvasW = 576
let canvasH = 288

// v1.3.0 — host-reported text capacity (textLayout.tr.capacity) for the current
// box/canvas. Probed once per canvas/connection; null = use fallback 7 rows.
let hostCapacity: number | null = null
let capacityProbed = false
let canvasSig = ""

let retryCount = 0
let retryTimer: ReturnType<typeof setTimeout> | null = null

// v1.2.0 — auto-scroll state: top row of the current window + end-of-content hold.
let scrollRow = 0
let scrollHold = false
let scrollTimer: ReturnType<typeof setTimeout> | null = null
/** The host's main-view display token of our last accepted frame (used by scroll ticks). */
let displayToken: string | undefined
/** Timer ticks stop while another app owns the display; a normal render takes it back. */
let scrollPausedByBlock = false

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
  snap.scroll = scrollSnapshot()
  return snap
}

/** v1.2.0 — what the glasses show now (for the phone preview). */
function scrollSnapshot(): ScrollState | null {
  const view = composeGlassView()
  return {
    ...view.info,
    visible: view.rows.slice(view.info.row, view.info.row + view.info.viewport),
  }
}

// ---------------------------------------------------------------------------
// Layout & metrics
// ---------------------------------------------------------------------------

function updateLayout(s: TypedMiniappSession<Channels>): void {
  const d = s.capabilities?.display
  canvasW = Number(d?.width) || Number(d?.resolution?.width) || 576
  canvasH = Number(d?.height) || Number(d?.resolution?.height) || 288
  const sig = `${canvasW}x${canvasH}`
  if (sig !== canvasSig) {
    canvasSig = sig
    hostCapacity = null
    capacityProbed = false
  }
}

/** Row count the host reported for our text element (textLayout[id].capacity). */
function readHostCapacity(result: RenderResult | null, id: string): number | null {
  const layout = result?.textLayout
  if (!layout || typeof layout !== "object") return null
  const entry = layout[id] || layout["text[0]"]
  return entry ? clampHostCapacity(entry.capacity) : null
}

/** Glasses typography from the canvas size: rows that fit and the row width budget. */
interface TextMetrics {
  /** v1.2.0 — 한 줄 가로 폭 예산(유닛: 한글 2 · ASCII 1) — G2 가로 폭을 넓게 채움. */
  maxUnits: number
  maxRows: number
  fontPx: number
}

function textMetrics(): TextMetrics {
  const fontPx = Math.max(12, Math.round(canvasH * 0.105)) // 30 on 288
  const rowPx = Math.round(fontPx * 1.22) // 37 on 288
  // v1.3.0: the full canvas height is used (no top/bottom margin) → 7 rows on 288.
  const maxRows = Math.max(2, Math.floor(canvasH / rowPx))
  // 54 units per row (Korean 27자 · ASCII 54자 · 혼합 35~45자) — 공용 scroll.ts 와 동일.
  return {maxUnits: LINE_MAX_UNITS, maxRows, fontPx}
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

/**
 * Rows for one entry: `원문\n→ 번역` when the original is shown, else just
 * the translation. When the provider sent no original, only the translation
 * is drawn. (v1.2.0: rows come from the shared wrapText — no character is clipped.)
 */
function entryRows(original: string, translated: string, showOriginal: boolean, maxUnits: number): string[] {
  const orig = original.trim()
  const tr = translated.trim()
  const rows: string[] = []
  const withOriginal = showOriginal && orig !== ""
  if (withOriginal) rows.push(...wrapText(orig, maxUnits))
  if (tr) rows.push(...wrapText(withOriginal ? `→ ${tr}` : tr, maxUnits))
  return rows
}

const PAUSE_ROW = "⏸ 일시정지 · 길게 눌러 재개"

// ---------------------------------------------------------------------------
// v1.2.0 — glasses view: wrapped rows + sliding window (auto-scroll)
// ---------------------------------------------------------------------------

interface GlassView {
  /** All wrapped content rows in order (previous block, then current block). */
  rows: string[]
  /** Row index where the newest block (current sentence / live line) begins. */
  currentStart: number
  info: ScrollInfo
  /** Content rows per window (4 when static, 3 when the indicator row shares the screen). */
  viewport: number
  overflow: boolean
  /** Lines drawn on the glasses: rows, or `[w/n]` + the current content window. */
  shown: string[]
  /** Content rows in the current window (indicator row excluded). */
  visible: string[]
}

function finalizeView(rows: string[], currentStart: number, viewportMax: number): GlassView {
  const staticInfo = scrollInfoFor(rows.length, viewportMax, 0)
  if (!staticInfo.overflow) {
    return {
      rows,
      currentStart,
      info: staticInfo,
      viewport: viewportMax,
      overflow: false,
      shown: rows.slice(),
      visible: rows.slice(),
    }
  }
  // Taller than one screen: one of the 4 rows carries the `[w/n]` indicator and
  // the 3 content rows scroll one row at a time, looping at the end.
  const body = Math.max(1, viewportMax - 1)
  const info = scrollInfoFor(rows.length, body, scrollRow)
  const visible = rows.slice(info.row, info.row + body)
  return {
    rows,
    currentStart,
    info,
    viewport: body,
    overflow: true,
    shown: [`[${info.window}/${info.windows}]`, ...visible],
    visible,
  }
}

/**
 * The current glasses view: the previous finalized sentence (context) + the
 * sentence being spoken right now (live) or the latest final one, every long
 * sentence wrapped at maxUnits. A sentence taller than the screen auto-scrolls.
 */
function composeGlassView(): GlassView {
  const m = textMetrics()
  const maxUnits = m.maxUnits
  // v1.3.0 — total rows on the glasses (progress row included when scrolling).
  const viewportMax = resolveScreenRows(state.settings.screenRows, hostCapacity, m.maxRows)
  const showOriginal = state.settings.showOriginal
  const hasLive = state.liveLine !== "" || state.liveOriginal !== ""
  const hist = state.history
  const blocks: string[][] = []
  if (hasLive) {
    for (const h of hist.slice(-(GLASS_BLOCKS - 1))) blocks.push(entryRows(h.original, h.translated, showOriginal, maxUnits))
    blocks.push(entryRows(state.liveOriginal, state.liveLine || state.liveOriginal, showOriginal, maxUnits))
  } else {
    for (const h of hist.slice(-GLASS_BLOCKS)) blocks.push(entryRows(h.original, h.translated, showOriginal, maxUnits))
  }

  if (blocks.length === 0) {
    const st = state.settings
    const row = st.paused ? PAUSE_ROW : `🎧 듣는 중… ${LANG_LABEL[st.sourceLang]} → ${LANG_LABEL[st.targetLang]}`
    return finalizeView([row], 0, viewportMax)
  }

  let currentStart = 0
  for (let i = 0; i < blocks.length - 1; i++) currentStart += (blocks[i] as string[]).length
  const rows: string[] = []
  for (const b of blocks) for (const r of b) rows.push(r)
  // While paused the last translation stays readable; the pause row scrolls with it.
  if (state.settings.paused) rows.push(PAUSE_ROW)
  return finalizeView(rows, currentStart, viewportMax)
}

/** Reset the scroll window to the top. */
function resetScroll(): void {
  scrollRow = 0
  scrollHold = false
}

/** Point the window at the start of the newest sentence (new final / new utterance). */
function snapScrollToCurrent(): void {
  const view = composeGlassView()
  if (!view.overflow) {
    scrollRow = 0
    scrollHold = false
    return
  }
  const maxRow = scrollMaxRow(view.rows.length, view.viewport)
  scrollRow = Math.min(Math.max(0, view.currentStart), maxRow)
  scrollHold = false
}

function cancelScrollTimer(): void {
  if (scrollTimer) {
    clearTimeout(scrollTimer)
    scrollTimer = null
  }
}

/** (Re)arm the auto-scroll timer: only while autoScroll is on and the content overflows. */
function armScrollTimer(): void {
  cancelScrollTimer()
  if (!session) return
  if (scrollPausedByBlock) return
  if (!state.settings.autoScroll) return
  const view = composeGlassView()
  if (!view.overflow) return
  const delay = SCROLL_INTERVAL_MS[state.settings.scrollSpeed] || SCROLL_INTERVAL_MS.normal
  scrollTimer = setTimeout(() => {
    scrollTimer = null
    void onScrollTick()
  }, delay)
}

/**
 * One auto-scroll step: advance the window by one row; on the last window hold
 * for one more interval, then loop back to the top.
 */
async function onScrollTick(): Promise<void> {
  const view = composeGlassView()
  if (!view.overflow || !state.settings.autoScroll || scrollPausedByBlock) {
    scrollHold = false
    return
  }
  const maxRow = scrollMaxRow(view.rows.length, view.viewport)
  if (scrollRow >= maxRow) {
    if (!scrollHold) {
      scrollHold = true
      armScrollTimer()
      return
    }
    scrollRow = 0
    scrollHold = false
  } else {
    scrollRow += 1
    scrollHold = false
  }
  await renderGlasses(true, {scrollTick: true})
}

/** Manual scroll step (phone buttons) — wraps around at the end. */
function stepScroll(delta: number): boolean {
  const view = composeGlassView()
  if (!view.overflow) return false
  const maxRow = scrollMaxRow(view.rows.length, view.viewport)
  const next = scrollRow + delta
  scrollRow = next > maxRow ? 0 : next < 0 ? maxRow : next
  scrollHold = false
  return true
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

/**
 * Draw the glasses view as ONE text element (id "tr"): the current scroll
 * window of wrapped rows (at most 4 rows). Rows taller than a screen slide by
 * one row per auto-scroll tick; while scrolling the first row is `[window/windows]`.
 */
async function renderGlasses(notifyUi = true, opts: {scrollTick?: boolean} = {}): Promise<void> {
  const s = session
  if (!s) return

  updateLayout(s)
  const scrollTick = opts.scrollTick === true
  // A normal (non-timer) render takes the display back if another app had it.
  if (!scrollTick) scrollPausedByBlock = false

  const view = composeGlassView()
  scrollRow = view.info.row
  const shown = view.shown.length > 0 ? view.shown : [""]
  // v1.3.0 — the first frame on this canvas asks the host for the box's real
  // text capacity (includeTextLayout → textLayout.tr.capacity) with an
  // unbounded line limit, then immediately redraws the real frame
  // (maxLines = shown.length) using that capacity for the row count.
  const probing = !capacityProbed && !scrollTick
  const board: RenderElement = {
    type: "text",
    id: TEXT_ID,
    box: {x: BOARD_BOX_X, y: 0, w: canvasW - BOARD_BOX_X * 2, h: canvasH},
    text: shown.join("\n"),
    style: {
      textWindow: "start",
      breakMode: "word",
      overflow: "ellipsis",
      maxLines: probing ? CAPACITY_PROBE_MAX_LINES : shown.length,
    },
  }

  // Timer ticks update only while our frame is still the current one; on hosts
  // that return a display token a stale tick is blocked instead of taking the
  // display back from another app.
  const withToken = scrollTick && !!displayToken
  try {
    const result = withToken
      ? await s.display.render([board], {ifDisplayToken: displayToken})
      : await s.display.render([board], probing ? {includeTextLayout: true} : {})
    if (!probing) recordDisplayResult(result, false)
    if (result.status === "blocked") {
      if (withToken) {
        displayToken = undefined
        scrollPausedByBlock = true
        cancelScrollTimer()
        if (notifyUi) pushState()
        return
      }
      // Another miniapp owns the display right now — try again shortly.
      scheduleRetry()
      if (probing) recordDisplayResult(result, false)
    } else {
      retryCount = 0
      cancelScheduledRetry()
      displayToken = result.displayToken
      if (probing) {
        capacityProbed = true
        const cap = readHostCapacity(result, TEXT_ID)
        if (cap !== null) hostCapacity = cap
        // Redraw at once with the real capacity and maxLines = shown.length.
        await renderGlasses(notifyUi)
        return
      }
    }
  } catch (err) {
    console.warn("[pickle-translate] display.render failed", err)
    recordDisplayResult(null, false, err)
    if (withToken) {
      displayToken = undefined
      scrollPausedByBlock = true
      cancelScrollTimer()
      if (notifyUi) pushState()
      return
    }
    scheduleRetry()
  }
  if (notifyUi) pushState()
  armScrollTimer()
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
    keepEnglishRaw: typeof v.keepEnglishRaw === "boolean" ? v.keepEnglishRaw : DEFAULT_SETTINGS.keepEnglishRaw,
    autoScroll: typeof v.autoScroll === "boolean" ? v.autoScroll : DEFAULT_SETTINGS.autoScroll,
    scrollSpeed: normalizeScrollSpeed(v.scrollSpeed),
    screenRows: normalizeScreenRows(v.screenRows),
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
      lastSource: "",
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    }
  } catch (err) {
    console.warn("[pickle-translate] loadState failed, starting fresh", err)
    state = freshState()
  }
}

// ---------------------------------------------------------------------------
// Language detection & text helpers (used by the direct engine)
// ---------------------------------------------------------------------------

/**
 * Rough script-based language guess — enough to tell whether a sentence is
 * already in the target language (skip translation) or is English
 * (keepEnglishRaw) without an extra API call.
 */
function detectScript(text: string): "" | "ko" | "ja" | "zh" | "en" | "es" {
  let hangul = 0
  let kana = 0
  let cjk = 0
  let latin = 0
  let esMark = 0
  for (const ch of text || "") {
    const code = ch.codePointAt(0) || 0
    if ((code >= 0xac00 && code <= 0xd7a3) || (code >= 0x1100 && code <= 0x11ff) || (code >= 0x3130 && code <= 0x318f)) {
      hangul++
    } else if (code >= 0x3040 && code <= 0x30ff) {
      kana++
    } else if (code >= 0x4e00 && code <= 0x9fff) {
      cjk++
    } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
      latin++
    } else if (code === 0xf1 || code === 0xd1 || "áéíóúüñ¿¡".includes(ch.toLowerCase())) {
      esMark++
    }
  }
  if (hangul > 0 && hangul >= kana && hangul >= cjk) return "ko"
  if (kana > 0) return "ja"
  if (cjk > 0) return "zh"
  if (latin > 0) return esMark > 0 ? "es" : "en"
  return ""
}

function baseLang(code: string): string {
  const c = (code || "").split("-")[0].toLowerCase()
  return c === "ko" || c === "en" || c === "ja" || c === "zh" || c === "es" ? c : ""
}

function isAlreadyTargetLang(text: string, target: TargetLang): boolean {
  const lang = detectScript(text)
  if (!lang) return false
  return lang === target
}

/** Show the sentence as-is (no translation call): already the target language, or English with keepEnglishRaw. */
function shouldKeepRaw(text: string, settings: Settings): boolean {
  if (isAlreadyTargetLang(text, settings.targetLang)) return true
  if (settings.keepEnglishRaw && settings.targetLang !== "en" && detectScript(text) === "en") return true
  return false
}

/** Lowercased, punctuation/space-free comparison key. */
function normalizeText(text: string): string {
  return (text || "")
    .toLowerCase()
    .replace(/[\s.,!?;:'"~…·\-()[\]{}“”‘’]/g, "")
}

/** BCP-47-ish wire tag for a history line. */
function wireTagFor(language: string, text: string): string {
  const base = baseLang(language)
  if (base) return LANG_TAG[base as Exclude<SourceLang, "auto">]
  if (language) return language
  const detected = detectScript(text)
  if (detected) return LANG_TAG[detected]
  return state.settings.sourceLang !== "auto" ? LANG_TAG[state.settings.sourceLang] : ""
}

// ---------------------------------------------------------------------------
// Direct translation engine (fetch → Google gtx, MyMemory fallback)
// ---------------------------------------------------------------------------

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      },
    )
  })
}

function apiTargetCode(target: TargetLang): string {
  return target === "zh" ? "zh-CN" : target
}

async function readJson(res: Response): Promise<unknown> {
  if (!res || typeof (res as Response).json !== "function") throw new Error("no response body")
  if (res.ok === false) throw new Error(`http ${res.status}`)
  return withTimeout(res.json() as Promise<unknown>, DIRECT_TIMEOUT_MS)
}

/** Google translate gtx endpoint: `data[0].map(x => x[0]).join("")`. */
async function translateViaGoogle(text: string, sl: string, tl: string): Promise<string> {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${tl}&dt=t&q=${encodeURIComponent(text)}`
  const res = await withTimeout(fetch(url), DIRECT_TIMEOUT_MS)
  const data = await readJson(res)
  const rows = Array.isArray(data) && Array.isArray((data as unknown[])[0]) ? ((data as unknown[])[0] as unknown[]) : []
  const out = rows.map((x) => (Array.isArray(x) && typeof x[0] === "string" ? (x[0] as string) : "")).join("").trim()
  if (!out) throw new Error("google: empty result")
  return out
}

/** MyMemory fallback → `responseData.translatedText`. */
async function translateViaMyMemory(text: string, sl: string, tl: string): Promise<string> {
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${sl}|${tl}`
  const res = await withTimeout(fetch(url), DIRECT_TIMEOUT_MS)
  const data = (await readJson(res)) as {responseData?: {translatedText?: string}} | null
  const out = (data?.responseData?.translatedText || "").trim()
  if (!out) throw new Error("mymemory: empty result")
  return out
}

async function translateDirectText(text: string): Promise<string> {
  const st = state.settings
  const tl = apiTargetCode(st.targetLang)
  const detected = detectScript(text)
  const googleSl = st.sourceLang === "auto" ? "auto" : st.sourceLang
  const mySl = st.sourceLang === "auto" ? detected || "en" : st.sourceLang

  try {
    return await translateViaGoogle(text, googleSl, tl)
  } catch (err) {
    console.warn("[pickle-translate] google translate failed, trying MyMemory", err)
  }
  return translateViaMyMemory(text, mySl, tl)
}

const directCache = new Map<string, {translated: string; ts: number}>()
const directInFlight = new Map<string, Promise<string>>()

function directCacheKey(text: string): string {
  const st = state.settings
  return `${st.sourceLang}>${st.targetLang}|${normalizeText(text)}`
}

function trimDirectCache(): void {
  if (directCache.size <= 60) return
  const entries = [...directCache.entries()].sort((a, b) => a[1].ts - b[1].ts)
  for (let i = 0; i < entries.length - 60; i++) directCache.delete(entries[i][0])
}

/** Translate one sentence with the direct engine, reusing recent results for the same text. */
function translateDirectCached(text: string): Promise<string> {
  const key = directCacheKey(text)
  const hit = directCache.get(key)
  if (hit && Date.now() - hit.ts <= DIRECT_CACHE_TTL_MS) return Promise.resolve(hit.translated)
  if (hit) directCache.delete(key)
  const inFlight = directInFlight.get(key)
  if (inFlight) return inFlight

  const p = translateDirectText(text)
    .then((translated) => {
      directCache.set(key, {translated, ts: Date.now()})
      trimDirectCache()
      return translated
    })
    .finally(() => {
      directInFlight.delete(key)
    })
  directInFlight.set(key, p)
  return p
}

// ---------------------------------------------------------------------------
// Engine bookkeeping: recent finals (dedupe), interim debounce
// ---------------------------------------------------------------------------

interface RecentFinal {
  id: string
  key: string
  source: "translation" | "direct"
  ts: number
  utteranceId?: string
}

let recentFinals: RecentFinal[] = []
let lastGenuineAt = 0
let interimTimer: ReturnType<typeof setTimeout> | null = null
let pendingInterim: {text: string; language: string; keepRaw: boolean; epoch: number; seq: number} | null = null
let interimSeq = 0
/** Bumped on pause / settings change / clear so stale in-flight results are dropped. */
let engineEpoch = 0

function pruneRecentFinals(now = Date.now()): void {
  recentFinals = recentFinals.filter(
    (r) => now - r.ts <= DEDUPE_WINDOW_MS && state.history.some((h) => h.id === r.id),
  )
  if (recentFinals.length > 30) recentFinals = recentFinals.slice(-30)
}

function findRecentFinal(key: string, utteranceId: string | undefined, now: number): RecentFinal | undefined {
  pruneRecentFinals(now)
  if (utteranceId) {
    const byUtter = recentFinals.find((r) => r.utteranceId && r.utteranceId === utteranceId)
    if (byUtter) return byUtter
  }
  return recentFinals.find((r) => r.key === key && now - r.ts <= DEDUPE_WINDOW_MS)
}

function cancelPendingInterim(): void {
  if (interimTimer) {
    clearTimeout(interimTimer)
    interimTimer = null
  }
  pendingInterim = null
  interimSeq++
}

// ---------------------------------------------------------------------------
// Subscriptions: cloud translation stream + transcription (direct fallback)
// ---------------------------------------------------------------------------

let translationUnsub: (() => void) | null = null
let transcriptionUnsub: (() => void) | null = null
/** The pair currently subscribed on the wire, e.g. "auto>ko-KR" ("" = none). */
let subscribedKey = ""

function wantedSubscriptionKey(): string {
  const st = state.settings
  if (st.paused) return ""
  return `${st.sourceLang}>${LANG_TAG[st.targetLang]}`
}

function stopSubscriptions(): void {
  for (const fn of [translationUnsub, transcriptionUnsub]) {
    if (!fn) continue
    try {
      fn()
    } catch {
      // already torn down
    }
  }
  translationUnsub = null
  transcriptionUnsub = null
  subscribedKey = ""
  lastGenuineAt = 0
  engineEpoch += 1
  cancelPendingInterim()
  directInFlight.clear()
}

/**
 * Keep the subscriptions alive together: none while paused; when the source
 * language is auto-detected, `translation.to(target)` + `transcription.on(...)`;
 * for a fixed source, `translation.fromTo(source, target)` +
 * `transcription.forLanguage(source, ...)`. Settings changes re-subscribe.
 */
function updateSubscriptions(s: TypedMiniappSession<Channels>): void {
  const key = wantedSubscriptionKey()
  if (key === subscribedKey) return
  stopSubscriptions()
  if (!key) return

  const st = state.settings
  const target = LANG_TAG[st.targetLang]
  const onTranslation = (data: TranslationData): void => {
    void handleTranslation(data).catch((err) => {
      console.warn("[pickle-translate] translation handler failed", err)
    })
  }
  const onTranscription = (data: TranscriptionData): void => {
    try {
      handleTranscription(data)
    } catch (err) {
      console.warn("[pickle-translate] transcription handler failed", err)
    }
  }

  let translationOk = false
  let transcriptionOk = false
  try {
    translationUnsub =
      st.sourceLang === "auto"
        ? s.translation.to(target, onTranslation)
        : s.translation.fromTo(LANG_TAG[st.sourceLang], target, onTranslation)
    translationOk = true
  } catch (err) {
    console.warn("[pickle-translate] translation subscription failed", err)
    translationUnsub = null
  }
  try {
    transcriptionUnsub =
      st.sourceLang === "auto"
        ? s.transcription.on(onTranscription)
        : s.transcription.forLanguage(LANG_TAG[st.sourceLang], onTranscription)
    transcriptionOk = true
  } catch (err) {
    console.warn("[pickle-translate] transcription subscription failed", err)
    transcriptionUnsub = null
  }
  subscribedKey = translationOk || transcriptionOk ? key : ""
}

function describeSubscription(): string {
  const st = state.settings
  const dir = `${LANG_LABEL[st.sourceLang]} → ${LANG_LABEL[st.targetLang]}`
  if (st.paused) return `⏸ 일시정지 · ${dir}`
  return `● 번역 중 · ${dir}`
}

function setReceiveSource(source: ReceiveSource): void {
  state.lastSource = source
}

// ---------------------------------------------------------------------------
// Translation stream handler (engine 1: the cloud's real translation)
// ---------------------------------------------------------------------------

/** A translation-stream result is real when it differs from the source text (not a passthrough). */
function isGenuineTranslation(translated: string, original: string): boolean {
  if (!translated) return false
  if (original) {
    if (normalizeText(translated) === normalizeText(original)) return false
    return true
  }
  // No originalText from the provider: judge by whether the text is in the target language.
  return isAlreadyTargetLang(translated, state.settings.targetLang)
}

async function handleTranslation(data: TranslationData): Promise<void> {
  await stateReady
  if (!data || state.settings.paused) return
  const translated = (data.text || "").trim()
  const original = (data.originalText || "").trim()
  if (!translated && !original) return

  if (!isGenuineTranslation(translated, original)) {
    // The stream had nothing to translate (or passed the original through):
    // run the transcription + direct fetch engine on the source sentence.
    const sourceText = original || translated
    await handleDirectText(sourceText, data.isFinal !== false, {
      language: data.sourceLanguage || "",
      utteranceId: data.utteranceId,
    })
    return
  }

  // Real translation from the cloud stream.
  lastGenuineAt = Date.now()
  cancelPendingInterim()

  if (data.isFinal === false) {
    const liveWasEmpty = state.liveLine === "" && state.liveOriginal === ""
    state.liveLine = translated
    state.liveOriginal = original
    setReceiveSource("translation")
    state.lastEvent = `듣는 중… ${shortLabel(translated)}`
    // A new utterance started: show it from its first row.
    if (liveWasEmpty) snapScrollToCurrent()
    await renderGlasses(true)
    return
  }

  state.liveLine = ""
  state.liveOriginal = ""
  const now = Date.now()
  const key = normalizeText(original || translated)
  const utteranceId = typeof data.utteranceId === "string" && data.utteranceId ? data.utteranceId : undefined
  pruneRecentFinals(now)
  let dup = utteranceId ? recentFinals.find((r) => r.utteranceId === utteranceId) : undefined
  if (!dup) dup = recentFinals.find((r) => r.key === key && now - r.ts <= DEDUPE_WINDOW_MS)
  if (!dup && !original) {
    // No originalText to match on: assume the last direct line from just now is this utterance.
    const last = recentFinals[recentFinals.length - 1]
    if (last && last.source === "direct" && now - last.ts <= 2500) dup = last
  }

  if (dup) {
    const idx = state.history.findIndex((h) => h.id === dup!.id)
    if (dup.source === "direct" && idx >= 0) {
      // Prefer the real translation: upgrade the direct line in place.
      const line = state.history[idx]
      line.original = original
      line.translated = translated
      line.sourceLanguage = data.sourceLanguage || line.sourceLanguage
      line.targetLanguage = data.targetLanguage || line.targetLanguage
      dup.source = "translation"
      dup.key = normalizeText(original || translated)
      dup.ts = now
      if (utteranceId) dup.utteranceId = utteranceId
      setReceiveSource("translation")
      state.lastEvent = `번역: ${shortLabel(translated)}`
      snapScrollToCurrent()
      await persist()
      await renderGlasses(true)
      return
    }
    // Same utterance arrived again on the stream → ignore.
    setReceiveSource("translation")
    await renderGlasses(true)
    return
  }

  const entry: TranslationLine = {
    id: newId("t"),
    original,
    translated,
    sourceLanguage: typeof data.sourceLanguage === "string" ? data.sourceLanguage : "",
    targetLanguage:
      typeof data.targetLanguage === "string" && data.targetLanguage ? data.targetLanguage : LANG_TAG[state.settings.targetLang],
    ts: now,
  }
  state.history.push(entry)
  if (state.history.length > MAX_HISTORY) state.history = state.history.slice(state.history.length - MAX_HISTORY)
  recentFinals.push({
    id: entry.id,
    key: normalizeText(original || translated),
    source: "translation",
    ts: now,
    utteranceId,
  })
  setReceiveSource("translation")
  state.lastEvent = `번역: ${shortLabel(entry.translated)}`
  // New final sentence → start reading it from its first row.
  snapScrollToCurrent()
  await persist()
  await renderGlasses(true)
}

// ---------------------------------------------------------------------------
// Transcription + direct translation engine (engine 2)
// ---------------------------------------------------------------------------

interface DirectOptions {
  language?: string
  utteranceId?: string
}

function handleTranscription(data: TranscriptionData): void {
  if (!data || state.settings.paused) return
  const text = (data.text || "").trim()
  if (!text) return
  const isFinal = data.isFinal === true
  const now = Date.now()
  // While the cloud translation stream is delivering real translations, it
  // takes priority — skip the direct engine so nothing is duplicated.
  if (lastGenuineAt > 0 && now - lastGenuineAt <= GENUINE_HEALTH_MS) return
  void handleDirectText(text, isFinal, {language: data.language || ""}).catch((err) => {
    console.warn("[pickle-translate] direct transcription handler failed", err)
  })
}

async function runInterimTranslation(p: {
  text: string
  language: string
  keepRaw: boolean
  epoch: number
  seq: number
}): Promise<void> {
  let translated = p.text
  if (!p.keepRaw) {
    try {
      translated = await translateDirectCached(p.text)
    } catch (err) {
      console.warn("[pickle-translate] interim direct translation failed", err)
      translated = p.text
    }
  }
  if (p.epoch !== engineEpoch || p.seq !== interimSeq || state.settings.paused) return
  const raw = p.keepRaw || translated === p.text
  const liveWasEmpty = state.liveLine === "" && state.liveOriginal === ""
  state.liveLine = translated
  state.liveOriginal = raw ? "" : p.text
  setReceiveSource("direct")
  state.lastEvent = `듣는 중… ${shortLabel(translated)}`
  if (liveWasEmpty) snapScrollToCurrent()
  await renderGlasses(true)
}

/**
 * Handle one source-language sentence through the direct engine.
 *  - interim (`isFinal: false`): 450ms debounce, then translate → live subtitle.
 *  - final (`isFinal: true`): translate now → history (duplicate sentences skipped).
 *  - sentences already in the target language, or English with keepEnglishRaw,
 *    are shown raw with no translation call.
 */
async function handleDirectText(text: string, isFinal: boolean, opts: DirectOptions = {}): Promise<void> {
  await stateReady
  if (!text || state.settings.paused) return
  const settings = state.settings
  const epoch = engineEpoch
  const keepRaw = shouldKeepRaw(text, settings)

  if (!isFinal) {
    const seq = ++interimSeq
    pendingInterim = {text, language: opts.language || "", keepRaw, epoch, seq}
    if (interimTimer) clearTimeout(interimTimer)
    interimTimer = setTimeout(() => {
      interimTimer = null
      const p = pendingInterim
      pendingInterim = null
      if (!p) return
      void runInterimTranslation(p)
    }, INTERIM_DEBOUNCE_MS)
    return
  }

  // Final → supersede any pending interim.
  cancelPendingInterim()

  const key = normalizeText(text)
  if (!key) return
  const now = Date.now()
  const dup = findRecentFinal(key, opts.utteranceId, now)
  if (dup) {
    if (state.liveLine || state.liveOriginal) {
      state.liveLine = ""
      state.liveOriginal = ""
      snapScrollToCurrent()
      await renderGlasses(true)
    }
    return
  }

  let translated = text
  let failed = false
  if (!keepRaw) {
    try {
      translated = await translateDirectCached(text)
    } catch (err) {
      failed = true
      translated = text
      console.warn("[pickle-translate] direct translation failed", err)
    }
  }
  if (epoch !== engineEpoch || state.settings.paused) return

  const raw = keepRaw || translated === text
  state.liveLine = ""
  state.liveOriginal = ""
  const entry: TranslationLine = {
    id: newId("t"),
    original: raw ? "" : text,
    translated: raw ? text : translated,
    sourceLanguage: wireTagFor(opts.language || "", text),
    targetLanguage: LANG_TAG[state.settings.targetLang],
    ts: Date.now(),
  }
  state.history.push(entry)
  if (state.history.length > MAX_HISTORY) state.history = state.history.slice(state.history.length - MAX_HISTORY)
  recentFinals.push({id: entry.id, key, source: "direct", ts: entry.ts, utteranceId: opts.utteranceId})
  setReceiveSource("direct")
  state.lastEvent = failed
    ? `직접 번역 실패 — 원문 표시: ${shortLabel(text)}`
    : raw
      ? `원문 그대로: ${shortLabel(text)}`
      : `직접 번역: ${shortLabel(entry.translated)}`
  snapScrollToCurrent()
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
  snapScrollToCurrent()
  if (session) updateSubscriptions(session)
  return sync(true)
}

async function toggleShowOriginal(): Promise<AppState> {
  state.settings.showOriginal = !state.settings.showOriginal
  state.lastEvent = state.settings.showOriginal ? "원문 함께 보기 ON" : "원문 함께 보기 OFF"
  snapScrollToCurrent()
  return sync(true)
}

async function clearHistory(): Promise<AppState> {
  const had = state.history.length > 0 || state.liveLine !== "" || state.liveOriginal !== ""
  state.history = []
  state.liveLine = ""
  state.liveOriginal = ""
  state.lastSource = ""
  recentFinals = []
  cancelPendingInterim()
  engineEpoch += 1
  resetScroll()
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
    const next = sanitizeSettings(settings)
    const engineChanged =
      next.sourceLang !== state.settings.sourceLang ||
      next.targetLang !== state.settings.targetLang ||
      next.keepEnglishRaw !== state.settings.keepEnglishRaw ||
      next.paused !== state.settings.paused
    // Only settings that change the rows on screen move the window back to the newest sentence;
    // toggling auto-scroll or its speed keeps the current reading position.
    const rowsChanged =
      next.showOriginal !== state.settings.showOriginal ||
      next.keepEnglishRaw !== state.settings.keepEnglishRaw ||
      next.paused !== state.settings.paused
    state.settings = next
    if (state.settings.paused && !wasPaused) {
      state.liveLine = ""
      state.liveOriginal = ""
    }
    if (engineChanged) {
      directCache.clear()
      cancelPendingInterim()
      engineEpoch += 1
      lastGenuineAt = 0
    }
    // showOriginal / keepEnglishRaw / paused may change the rows on the glasses.
    if (rowsChanged) snapScrollToCurrent()
    updateSubscriptions(s)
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
    // v1.3.0 — a tap on the status badge re-asks the host for its text capacity.
    capacityProbed = false
    return sync()
  })

  s.ui.handle("scrollStep", async ({delta}) => {
    await stateReady
    const d = typeof delta === "number" && Number.isFinite(delta) ? Math.trunc(delta) : 1
    if (stepScroll(d || 1)) return sync()
    return cloneState()
  })
}

// ---------------------------------------------------------------------------
// Startup (also called by the smoke test with a fake session)
// ---------------------------------------------------------------------------

export async function startMiniapp(s: TypedMiniappSession<Channels>): Promise<void> {
  session = s
  updateLayout(s)
  cancelScrollTimer()
  cancelScheduledRetry()
  scrollRow = 0
  scrollHold = false
  scrollPausedByBlock = false
  displayToken = undefined
  // v1.3.0 — a fresh session re-asks the host for its text capacity.
  hostCapacity = null
  capacityProbed = false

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
    // v1.3.0 — re-probe the host's text capacity for the new display shape.
    capacityProbed = false
    void stateReady.then(() => renderGlasses())
  })

  s.on("visibility", (v) => {
    if (v === "foreground") void stateReady.then(() => renderGlasses())
  })

  stateReady = loadState(s)
  await stateReady
  // A (re)start is a fresh session: tear down anything left from the previous
  // one so the subscriptions are registered on this session too.
  stopSubscriptions()
  updateSubscriptions(s)
  // v1.2.0: open on the newest sentence (its first row) after a restart.
  snapScrollToCurrent()
  await renderGlasses()
}

/** Test hook: the current state snapshot (same shape the UI receives). */
export function getStateForTest(): AppState {
  return cloneState()
}

/** Test hook (v1.2.0): run one auto-scroll step without waiting for the timer. */
export async function scrollTickForTest(): Promise<void> {
  await onScrollTick()
}

/** Test hook: stop every pending timer (scroll / retry) so the process can exit. */
export function stopTimersForTest(): void {
  cancelScrollTimer()
  cancelScheduledRetry()
}

/** Test hook: the row label for a wire language tag. */
export function languageLabelForTest(code: string): string {
  return langLabel(code)
}
