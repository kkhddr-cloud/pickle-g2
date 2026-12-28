/**
 * 피클 G2 체크리스트 — background layer (always-on JSContext).
 *
 *  - Reads phone notifications (READ_NOTIFICATIONS) and, when they come from
 *    Pickle or match a user keyword, parses the text into a checklist and
 *    pins it on the Even Realities G2 display (576x288) with no durationMs,
 *    so it stays until the user changes or clears it.
 *  - Long lists are paged; glasses touch / button gestures move pages,
 *    check items, undo, and toggle the display.
 *  - Talks to the on-demand UI WebView over `session.ui` (typed channels).
 *
 * Background runtime is a bare JS engine: no DOM, no Node APIs. Only
 * ECMAScript + the documented session.* modules are used here.
 */

import type {PhoneNotificationData, RenderElement, RenderResult, TranscriptionData, TypedMiniappSession} from "@mentra/miniapp/background"
import type {
  AppState,
  Channels,
  ChecklistItem,
  CowDb,
  CowRecord,
  DictateFilter,
  DictationNote,
  DisplayDiagnostics,
  DocView,
  HistoryView,
  LookupEntry,
  MemoNote,
  PickleNotification,
  ScrollState,
  Settings,
  VoiceDiagnostics,
  VoiceMode,
} from "../shared/channels"
import {farmNamesOf, historyLines, lookupSummaryLine, parseCowDb, searchCows, todayISO} from "../shared/cowdb"
import {matchNotification, parseChecklist, parseNotification, type ParsedLine} from "../shared/parse"
import {
  HEADER_MAX_UNITS,
  LINE_MAX_UNITS,
  MAX_SCREEN_ROWS,
  SCROLL_INTERVAL_MS,
  SCROLL_SPEED_LABEL,
  charWidth,
  clampHostCapacity,
  normalizeScreenRows,
  normalizeScrollSpeed,
  resolveScreenRows,
  scrollIndicator,
  scrollInfoFor,
  scrollMaxRow,
  textWidth,
  wrapText,
  type ScrollInfo,
} from "../shared/scroll"
import {
  classifyDictation,
  dictationNumbers,
  findItemIndexesByNumber,
  isHistoryClose,
  isMemoCommand,
  isScrollCommand,
  matchDictationCommand,
  normalizeDictation,
  parseCowLookup,
  parseFarmCommand,
  parseSortCommand,
  parseVoice,
  sortChecklistByNumber,
  type DictateCommand,
} from "../shared/voice"

/** v1.4.0 — v1.3.0의 기본값 trigger로 저장된 기존 사용자를 새 기본값 smart로 한 번 옮긴다. */
const FILTER_MIGRATION_KEY = "pickleG2.filterMigrated.v14"
const STORAGE_KEY = "pickleG2.state.v1"
/** v1.1.0 — cow history DB JSON (phone-local only; never bundled or pushed). */
const COWDB_KEY = "pickleG2.cowDb.v1"
const MAX_NOTIFICATIONS = 30
const MAX_NOTES = 200
/** v1.6.0 — "메모 …" collection cap and the 🔍 조회 내역 log cap. */
const MAX_MEMOS = 200
const MAX_LOOKUPS = 50
/** v1.6.0 — same number looked up again within this window updates the newest log entry instead of adding one. */
const LOOKUP_DEDUP_MS = 60000
/**
 * v1.3.0 — 한 화면 줄 수 최대화.
 * The canvas (576x288) is filled top to bottom (box y=0, h=canvasH) and the
 * body row count is no longer capped at 4: the host's
 * `textLayout.board.capacity` sets it when reported, otherwise the G2 default
 * is 7 total rows (1 header + 6 body). The phone can pin 5/6/7/8 rows.
 */
/** Row limit sent on the one-shot capacity probe (never clips the real frame). */
const CAPACITY_PROBE_MAX_LINES = MAX_SCREEN_ROWS
/** Both apps use the same full-height, near-zero-side-margin text box. */
const BOARD_BOX_X = 2

const DEFAULT_SETTINGS: Settings = {
  keywords: ["[", "수정", "권영학", "여성일", "체크"],
  apps: ["Pickle", "피클"],
  autoPin: true,
  listen: true,
  voiceControl: true,
  dictateEnabled: true,
  // v1.4.0 — 기본은 목적 명령어만(자동): v1.4.2부터 기록·감정·수정(그리고 v1.5.0
  // 처치·피지·주사·사이더·지엔·비육·분만·일정·농장) 명령어가 든 말만 받아쓰고,
  // 업무 키워드만 있거나 숫자만 있는 말·인사·잡담·단독 숫자는 거른다.
  dictateFilter: "smart",
  // v1.1.0: DB가 로드돼 있으면 체크리스트에 없는 4자리 숫자 단독 발화도 이력 조회.
  cowBareLookup: true,
  // v1.2.0: 줄을 넘으면 자동 스크롤(기본 켜짐 · 보통 2.5초).
  autoScroll: true,
  scrollSpeed: "normal",
  // v1.3.0: host capacity / 7 total rows by default; phone can pin 5/6/7/8.
  screenRows: "auto",
  // v1.3.0: 한국어 전용 forLanguage("ko-KR") 우선 (실패 시 on() 폴백).
  voiceLang: "ko",
}


function defaultSettings(): Settings {
  return {
    keywords: [...DEFAULT_SETTINGS.keywords],
    apps: [...DEFAULT_SETTINGS.apps],
    autoPin: DEFAULT_SETTINGS.autoPin,
    listen: DEFAULT_SETTINGS.listen,
    voiceControl: DEFAULT_SETTINGS.voiceControl,
    dictateEnabled: DEFAULT_SETTINGS.dictateEnabled,
    dictateFilter: DEFAULT_SETTINGS.dictateFilter,
    cowBareLookup: DEFAULT_SETTINGS.cowBareLookup,
    autoScroll: DEFAULT_SETTINGS.autoScroll,
    scrollSpeed: DEFAULT_SETTINGS.scrollSpeed,
    screenRows: DEFAULT_SETTINGS.screenRows,
    voiceLang: DEFAULT_SETTINGS.voiceLang,
  }
}

function freshState(): AppState {
  return {
    title: "",
    items: [],
    page: 0,
    visible: true,
    notes: [],
    memos: [],
    lookupHistory: [],
    notesPage: 0,
    notesPages: 1,
    sourceId: null,
    notifications: [],
    originalOrder: null,
    settings: defaultSettings(),
    lastChecked: null,
    updatedAt: Date.now(),
    pages: 1,
    pageSize: 6,
    cowDb: null,
    activeFarm: null,
    history: null,
    doc: null,
    scroll: null,
    voice: null,
  }
}

let state: AppState = freshState()
let session: TypedMiniappSession<Channels> | null = null
let stateReady: Promise<void> = Promise.resolve()
/** v1.1.0 — cow history DB loaded from phone storage (null until the user loads a file). */
let cowDb: CowDb | null = null

// v1.2.0 — auto-scroll state: top row of the current window + end-of-content hold.
let scrollRow = 0
let scrollHold = false
let scrollTimer: ReturnType<typeof setTimeout> | null = null
/** The host's main-view display token of our last accepted frame (used by scroll ticks). */
let displayToken: string | undefined
/** Timer ticks stop while another app owns the display; a normal render takes it back. */
let scrollPausedByBlock = false

// Layout (raw device px). Even Realities G2 = 576 x 288.
let canvasW = 576
let canvasH = 288
let headerH = 40
let lineH = 36
let pageSize = 6

// v1.3.0 — host-reported text capacity (textLayout.board.capacity) for the
// current box/canvas. Probed once per canvas/connection; null = use fallback 7.
let hostCapacity: number | null = null
let capacityProbed = false
let canvasSig = ""

let retryCount = 0
let retryTimer: ReturnType<typeof setTimeout> | null = null

// v1.4.0 — short voice feedback in the glasses header.
//  - "interim": 🎙 {받아쓸 문구} 4초 — final이 오거나 받아쓰기 줄이 저장되면 끝.
//    v1.5.1 — 받아쓰기로 저장될 말(필터 통과)만 띄운다. 잡담은 안경에 표시하지 않는다.
//  - "banner": {문구} 2초 — "✓ 화면 비움 · 새로 시작" 같은 확인 배너.
// The board itself stays the single text element: the flash replaces the header
// row for its duration (idle board stays underneath).
// v1.5.1 — 잡담 필터로 걸러진 말은 안경 머리글에 절대 띄우지 않는다(폰에만 표시).
type VoiceFlashKind = "interim" | "banner"
interface VoiceFlash {
  text: string
  kind: VoiceFlashKind
  until: number
}
const VOICE_FLASH_INTERIM_MS = 4000
/** v1.6.1 — "✓ 숫자 오름차순 정렬" / "✓ 원래 순서로 복구" banner duration (2.5s). */
const SORT_FLASH_MS = 2500
let voiceFlash: VoiceFlash | null = null
let voiceFlashTimer: ReturnType<typeof setTimeout> | null = null

/** Single text element that carries the whole board (header + items). */
const BOARD_ID = "board"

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

function cloneState(): AppState {
  clampPage()
  clampNotesPage()
  const snap = JSON.parse(JSON.stringify(state)) as AppState
  snap.pages = pageCount()
  snap.pageSize = checklistCap()
  snap.notesPages = notesPageCount()
  snap.scroll = scrollSnapshot()
  snap.voice = voiceSnapshot()
  return snap
}

/** v1.2.0 — what the glasses show now (header + visible rows) for the phone UI preview. */
function scrollSnapshot(): ScrollState | null {
  const view = buildGlassView()
  if (!view) return null
  const visible = view.rows.slice(view.info.row, view.info.row + view.viewport).map((r) => r.text)
  return {kind: view.kind, header: view.header, ...view.info, visible}
}

// ---------------------------------------------------------------------------
// Layout & rendering
// ---------------------------------------------------------------------------

function updateLayout(s: TypedMiniappSession<Channels>): void {
  const d = s.capabilities?.display
  const w = Number(d?.width) || Number(d?.resolution?.width) || 576
  const h = Number(d?.height) || Number(d?.resolution?.height) || 288
  canvasW = w
  canvasH = h
  headerH = Math.max(30, Math.round(h * 0.14)) // 40 on 288
  lineH = Math.max(26, Math.round(h * 0.125)) // 36 on 288
  pageSize = Math.max(1, Math.floor((h - headerH - 2) / lineH)) // 6 on 288 → 1 header + 6 body = 7 total
  const sig = `${w}x${h}`
  if (sig !== canvasSig) {
    canvasSig = sig
    hostCapacity = null
    capacityProbed = false
  }
}

/** v1.3.0 — total rows on the glasses (header row included). */
function totalScreenRows(): number {
  return resolveScreenRows(state.settings.screenRows, hostCapacity, pageSize + 1)
}

/** v1.3.0 — body rows visible at once (total rows minus the 1 header row). */
function scrollViewport(): number {
  return Math.max(1, totalScreenRows() - 1)
}

/** Row count the host reported for our text element (textLayout[id].capacity). */
function readHostCapacity(result: RenderResult | null, id: string): number | null {
  const layout = result?.textLayout
  if (!layout || typeof layout !== "object") return null
  const entry = layout[id] || layout["text[0]"]
  return entry ? clampHostCapacity(entry.capacity) : null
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

// Unified board layout (v1.0.4): one header line + `pageSize` body lines.
//  - both checklist and dictation: checklist half + newest dictation lines
//  - checklist only: all checklist lines
//  - dictation only: newest dictation lines (auto-scroll: the newest window)
// v1.6.0 — dictation = farm notes (📝) + separate memo lines (🗒).
function bothShown(): boolean {
  return state.items.length > 0 && (state.notes.length > 0 || state.memos.length > 0)
}

/** Checklist items per page on the glasses (halved when dictation shares the board). */
function checklistCap(): number {
  const vp = scrollViewport()
  if (!bothShown()) return vp
  return Math.max(1, Math.floor(vp / 2))
}

/** Rows on the glasses left for dictated lines (notes + memos). */
function dictationBudget(): number {
  const vp = scrollViewport()
  if (!bothShown()) return vp
  return Math.max(1, vp - Math.floor(vp / 2))
}

/** Dictated lines per window on the glasses (shared between notes and memos when both exist). */
function notesCap(): number {
  const budget = dictationBudget()
  if (state.notes.length > 0 && state.memos.length > 0) return Math.max(1, Math.ceil(budget / 2))
  return budget
}

/** v1.6.0 — memo lines per window on the glasses (newest window only, no back-paging). */
function memoCap(): number {
  const budget = dictationBudget()
  if (state.notes.length > 0 && state.memos.length > 0) return Math.max(1, budget - Math.ceil(budget / 2))
  return budget
}

function pageCount(): number {
  return Math.max(1, Math.ceil(state.items.length / checklistCap()))
}

function clampPage(): void {
  const pages = pageCount()
  if (state.page > pages - 1) state.page = pages - 1
  if (state.page < 0) state.page = 0
}

function notesPageCount(): number {
  return Math.max(1, Math.ceil(state.notes.length / notesCap()))
}

function clampNotesPage(): void {
  const pages = notesPageCount()
  if (state.notesPage > pages - 1) state.notesPage = pages - 1
  if (state.notesPage < 0) state.notesPage = 0
}

/** Current checklist page slice (max `checklistCap()` items). */
function checklistWindow(): ChecklistItem[] {
  const cap = checklistCap()
  const start = state.page * cap
  return state.items.slice(start, start + cap)
}

/**
 * Dictated lines for the current window, oldest → newest. notesPage 0 is
 * ALWAYS the newest window (`slice(-cap)`): a new line pushes old ones up and
 * stays visible at the bottom line (auto-scroll). Older windows are only for
 * manual back-paging.
 */
function notesWindow(): DictationNote[] {
  const cap = notesCap()
  const end = Math.max(0, state.notes.length - state.notesPage * cap)
  const start = Math.max(0, end - cap)
  return state.notes.slice(start, end)
}

/** v1.6.0 — newest memo lines shown on the glasses (always the latest window). */
function memoWindow(): MemoNote[] {
  const cap = memoCap()
  return state.memos.slice(Math.max(0, state.memos.length - cap))
}

/** Short glasses-header badge for the dictation filter (fits the 16em header budget). */
function dictateBadge(): string {
  if (!state.settings.dictateEnabled) return "🎙꺼짐"
  if (state.settings.dictateFilter === "smart") return "🎙자동"
  if (state.settings.dictateFilter === "all") return "🎙전체"
  return "🎙대기"
}

/** Keep one logical line on one glasses row: shorten with … past LINE_MAX_UNITS. */
function fitLine(text: string): string {
  return fitWidth(text, LINE_MAX_UNITS)
}

/** v1.2.0 — shorten `text` with … when it exceeds `maxUnits` (한글 2 · ASCII 1 유닛). */
function fitWidth(text: string, maxUnits: number): string {
  let w = 0
  let out = ""
  for (const ch of text) {
    const cw = charWidth(ch)
    if (w + cw > maxUnits - 2) return `${out}…`
    w += cw
    out += ch
  }
  return out
}

/** Append the `[2/5]` progress indicator inside the LINE_MAX_UNITS row budget. */
function headerWithIndicator(base: string, indicator: string): string {
  if (!indicator) return fitLine(base)
  const suffix = ` ${indicator}`
  const room = LINE_MAX_UNITS - textWidth(suffix)
  return `${fitWidth(base, room)}${suffix}`
}

// ---------------------------------------------------------------------------
// v1.2.0 — glasses view: wrapped rows + sliding window (auto-scroll)
// ---------------------------------------------------------------------------

interface ViewRow {
  text: string
  /** Checklist item index this row belongs to (tap-to-check / visible order). */
  item?: number
}

interface GlassView {
  kind: "board" | "history" | "doc"
  header: string
  rows: ViewRow[]
  viewport: number
  info: ScrollInfo
}

function buildBoardRows(): ViewRow[] {
  const rows: ViewRow[] = []
  const hasItems = state.items.length > 0
  const hasNotes = state.notes.length > 0
  const hasMemos = state.memos.length > 0
  if (hasItems) {
    const start = state.page * checklistCap()
    const items = checklistWindow()
    for (let k = 0; k < items.length; k++) {
      const item = items[k] as ChecklistItem
      for (const text of wrapText(`${item.done ? "✓" : "□"} ${item.text}`, LINE_MAX_UNITS)) {
        rows.push({text, item: start + k})
      }
    }
  }
  if (hasNotes) {
    // v1.4.0 — 받아쓰기 메모는 체크리스트와 확실히 구분되도록 항상 `📝 ` 로 시작.
    for (const note of notesWindow()) {
      for (const text of wrapText(`📝 ${note.text}`, LINE_MAX_UNITS)) rows.push({text})
    }
  }
  if (hasMemos) {
    // v1.6.0 — "메모 …" 명령으로 저장한 줄은 체크리스트·현장 기록과 구분되는 `🗒 ` 로.
    for (const memo of memoWindow()) {
      for (const text of wrapText(`🗒 ${memo.text}`, LINE_MAX_UNITS)) rows.push({text})
    }
  }
  return rows
}

/** v1.4.0 — the idle line shown when both checklist and notes are empty (board is never blank). */
const IDLE_LINE = '🎙 대기 중 — "기록 …" 또는 개체번호로 시작'

/** v1.4.0 — the active voice feedback line (`🎙 {받아쓸 문구}` / banner) or null when expired. */
function voiceFlashHeader(): string | null {
  if (!voiceFlash) return null
  if (Date.now() >= voiceFlash.until) return null
  const label = voiceFlash.kind === "banner" ? voiceFlash.text : `🎙 ${voiceFlash.text}`
  return fitWidth(label, LINE_MAX_UNITS)
}

function cancelVoiceFlashTimer(): void {
  if (voiceFlashTimer) {
    clearTimeout(voiceFlashTimer)
    voiceFlashTimer = null
  }
}

/** v1.4.0 — put `text` in the glasses header for `ms`, then restore the normal header. */
function setVoiceFlash(text: string, kind: VoiceFlashKind, ms: number): void {
  const t = (text || "").replace(/\s+/g, " ").trim()
  if (!t) return
  voiceFlash = {text: t, kind, until: Date.now() + ms}
  cancelVoiceFlashTimer()
  voiceFlashTimer = setTimeout(() => {
    voiceFlashTimer = null
    if (voiceFlash && Date.now() >= voiceFlash.until) {
      voiceFlash = null
      // Redraw so the normal header (or a cleared empty board) comes back.
      void renderGlasses(true)
    }
  }, ms)
}

/** v1.4.0 — drop the current flash (new final utterance / new screen). */
function clearVoiceFlash(): void {
  cancelVoiceFlashTimer()
  voiceFlash = null
}

/** Board header (`✓완료/전체 · 📝메모수 · 🎙대기` + `[2/5]` when scrolling). */
function buildBoardHeader(info: ScrollInfo): string {
  // v1.4.0 — while listening / after a filtered utterance the header itself shows 🎙 feedback.
  const flash = voiceFlashHeader()
  if (flash) return flash
  const hasItems = state.items.length > 0
  const indicator = scrollIndicator(info)
  const indSuffix = indicator ? ` ${indicator}` : ""
  const mic = ` · ${dictateBadge()}`
  const nPages = notesPageCount()
  // v1.6.0 — "메모 …" 모음 개수는 메모가 있을 때만 머리글에 붙인다.
  const memoPart = state.memos.length > 0 ? ` · 🗒 ${state.memos.length}` : ""
  let header: string
  if (!hasItems) {
    header = `📝 ${state.notes.length}${memoPart}`
    if (nPages > 1) {
      const suffix = ` · ${state.notesPage + 1}/${nPages}`
      if (textWidth(header + suffix + indSuffix + mic) <= HEADER_MAX_UNITS) header += suffix
    }
  } else {
    let done = 0
    for (const it of state.items) if (it.done) done += 1
    const title = state.title.trim()
    const counts = `✓ ${done}/${state.items.length} · 📝 ${state.notes.length}${memoPart}`
    const withTitle = title ? `${title} · ${counts}` : counts
    header = title && textWidth(withTitle + indSuffix + mic) <= HEADER_MAX_UNITS ? withTitle : counts
    if (nPages > 1) {
      const suffix = ` · 📝${state.notesPage + 1}/${nPages}`
      if (textWidth(header + suffix + indSuffix + mic) <= HEADER_MAX_UNITS) header += suffix
    }
  }
  if (indicator && textWidth(header + indSuffix + mic) <= LINE_MAX_UNITS) header += indSuffix
  // While scrolling the `[w/n]` indicator is part of the row; the mic badge still goes in when it fits.
  if (textWidth(header + mic) <= (indicator ? LINE_MAX_UNITS : HEADER_MAX_UNITS)) header += mic
  // v1.5.0 — 활성 농장이 있으면 머리글 끝에 `🏠 [농장]` 을 붙인다 (여유가 있을 때만).
  const farmTag = state.activeFarm ? ` · 🏠${state.activeFarm}` : ""
  if (farmTag && textWidth(header + farmTag) <= (indicator ? LINE_MAX_UNITS : HEADER_MAX_UNITS)) header += farmTag
  return fitLine(header)
}

/**
 * Build the current glasses view (pure):
 *  - doc overlay (📄 긴 글 / 피클 답변) → wrapped text
 *  - history overlay (🐂 개체 이력) → wrapped history lines
 *  - board → checklist page + newest notes window, every long line wrapped
 * Rows taller than the viewport are scrolled by the auto-scroll timer.
 */
function buildGlassView(): GlassView | null {
  clampPage()
  clampNotesPage()
  const viewport = scrollViewport()

  if (state.doc && state.visible) {
    const rows: ViewRow[] = wrapText(state.doc.text, LINE_MAX_UNITS).map((text) => ({text}))
    const info = scrollInfoFor(rows.length, viewport, scrollRow)
    const base = `📄 ${state.doc.title || "긴 글"}`
    return {kind: "doc", header: headerWithIndicator(base, scrollIndicator(info)), rows, viewport, info}
  }

  if (state.history && state.visible) {
    const rows: ViewRow[] = wrapText(state.history.lines.join("\n"), LINE_MAX_UNITS).map((text) => ({text}))
    const info = scrollInfoFor(rows.length, viewport, scrollRow)
    const h = state.history
    const base = `🐂 ${h.n}${h.farm ? ` · ${h.farm}` : ""} · 이력`
    return {kind: "history", header: headerWithIndicator(base, scrollIndicator(info)), rows, viewport, info}
  }

  const hasItems = state.items.length > 0
  const hasNotes = state.notes.length > 0
  const hasMemos = state.memos.length > 0
  if (!state.visible) return null
  if (!hasItems && !hasNotes && !hasMemos) {
    // v1.4.0 — 내용이 다 비어도 안경이 꺼진 것처럼 보이지 않도록 대기 보드를 띄운다.
    // ("화면 숨겨"로 state.visible=false 일 때 만 render([]) 로 완전히 지운다.)
    const flash = voiceFlashHeader()
    const idleBase = `피클 G2 · ${dictateBadge()}`
    const idleFarm = state.activeFarm ? ` · 🏠${state.activeFarm}` : ""
    const idleHeader = idleFarm && textWidth(idleBase + idleFarm) <= HEADER_MAX_UNITS ? idleBase + idleFarm : idleBase
    const header = flash || fitLine(idleHeader)
    const rows: ViewRow[] = [{text: fitLine(IDLE_LINE)}]
    const idleInfo = scrollInfoFor(rows.length, viewport, 0)
    return {kind: "board", header, rows, viewport, info: idleInfo}
  }
  const rows = buildBoardRows()
  const info = scrollInfoFor(rows.length, viewport, scrollRow)
  return {kind: "board", header: buildBoardHeader(info), rows, viewport, info}
}

/** Reset the scroll window to the top (new list, page change, new overlay). */
function resetScroll(): void {
  scrollRow = 0
  scrollHold = false
}

/** Show the newest rows (last window) — used when a new dictated line arrives. */
function snapScrollToBottom(): void {
  const view = buildGlassView()
  scrollRow = view ? scrollMaxRow(view.rows.length, view.viewport) : 0
  scrollHold = false
}

/** Is the current glasses content taller than one screen? */
function currentOverflow(): boolean {
  const view = buildGlassView()
  return !!view && view.info.overflow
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
  const view = buildGlassView()
  if (!view || !view.info.overflow) return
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
  const view = buildGlassView()
  if (!view || !view.info.overflow || !state.settings.autoScroll || scrollPausedByBlock) {
    scrollHold = false
    return
  }
  const maxRow = scrollMaxRow(view.rows.length, view.viewport)
  if (scrollRow >= maxRow) {
    if (!scrollHold) {
      // Pause briefly on the last window before looping back to the top.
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

/** Manual scroll step (phone buttons / "다음" voice) — wraps around at the end. */
function stepScroll(delta: number): boolean {
  const view = buildGlassView()
  if (!view || !view.info.overflow) return false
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
 * Draw the current glasses view as ONE text element (id "board"): a fixed
 * header line plus up to 4 body rows of the current scroll window. Every
 * logical line is word-wrapped to LINE_MAX_UNITS (54 units); when the wrapped rows are taller
 * than the window, the auto-scroll timer slides the window down one row at a
 * time and the header shows `[window/windows]`.
 * Splitting the board into many positioned elements can hit the host's
 * element budget; a single text wall in one box stays pinned (no durationMs).
 */
async function renderGlasses(notifyUi = true, opts: {scrollTick?: boolean} = {}): Promise<void> {
  const s = session
  if (!s) return

  updateLayout(s)
  const scrollTick = opts.scrollTick === true
  // A normal (non-timer) render takes the display back if another app had it.
  if (!scrollTick) scrollPausedByBlock = false

  const view = buildGlassView()
  if (!view) {
    try {
      const result = await s.display.render([])
      recordDisplayResult(result, true)
      displayToken = result.displayToken
      if (result.status === "blocked") scheduleRetry()
      else {
        retryCount = 0
        cancelScheduledRetry()
      }
    } catch (err) {
      console.warn("[pickle-g2] display.render([]) failed", err)
      recordDisplayResult(null, true, err)
      scheduleRetry()
    }
    cancelScrollTimer()
    if (notifyUi) pushState()
    return
  }

  scrollRow = view.info.row
  const visible = view.rows.slice(view.info.row, view.info.row + view.viewport).map((r) => r.text)
  const lines: string[] = [view.header, ...visible]
  const maxLines = lines.length

  // v1.3.0 — the first frame on this canvas asks the host how many rows the
  // full-height box can really show (render(..., {includeTextLayout:true}) →
  // textLayout.board.capacity). That probe frame uses an unbounded line limit
  // and is then immediately redrawn with maxLines = lines.length (the real
  // frame), using the host capacity for the body row count.
  const probing = !capacityProbed && !scrollTick
  const board: RenderElement = {
    type: "text",
    id: BOARD_ID,
    box: {x: BOARD_BOX_X, y: 0, w: canvasW - BOARD_BOX_X * 2, h: canvasH},
    text: lines.join("\n"),
    style: {breakMode: "word", overflow: "ellipsis", maxLines: probing ? CAPACITY_PROBE_MAX_LINES : maxLines},
  }

  // Timer ticks update only while our frame is still the current one; on hosts
  // that return a display token a stale tick is blocked instead of taking the
  // display back from another app.
  const withToken = scrollTick && !!displayToken
  try {
    const result = withToken
      ? await s.display.render([board], {ifDisplayToken: displayToken})
      : await s.display.render([board], probing ? {includeTextLayout: true} : {})
    // On the probe frame the host's capacity is what we came for: record the
    // final (capacity-derived) frame's status below, not the temporary probe's.
    if (!probing) recordDisplayResult(result, false)
    if (result.status === "blocked") {
      if (withToken) {
        // Another app owns the display now — stop ticking until a normal render.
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
        const cap = readHostCapacity(result, BOARD_ID)
        if (cap !== null) hostCapacity = cap
        // Redraw at once with the real capacity and maxLines = lines.length.
        await renderGlasses(notifyUi)
        return
      }
    }
  } catch (err) {
    console.warn("[pickle-g2] display.render failed", err)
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
    // 이력·긴 글 오버레이·스크롤·DB 오류는 화면용 임시 값 — 저장하지 않는다.
    const save: AppState = {...state}
    delete save.history
    delete save.doc
    delete save.scroll
    delete save.voice
    delete save.voiceFiltered
    delete save.cowDbError
    await s.storage.set(STORAGE_KEY, JSON.stringify(save))
  } catch (err) {
    console.warn("[pickle-g2] storage.set failed", err)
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
  clampPage()
  if (rerender) await renderGlasses(false)
  await persist()
  pushState()
  return cloneState()
}

function sanitizeStringList(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback]
  const out: string[] = []
  for (const v of value) {
    if (typeof v !== "string") continue
    const t = v.trim()
    if (!t) continue
    if (out.indexOf(t) === -1) out.push(t)
    if (out.length >= 40) break
  }
  return out
}

/** v1.6.1 — keep the stored pre-sort item id order only when it still matches current items. */
function sanitizeOriginalOrder(value: unknown, items: ChecklistItem[]): string[] | null {
  if (!Array.isArray(value) || items.length === 0) return null
  const known = new Set<string>()
  for (const it of items) known.add(it.id)
  const out: string[] = []
  for (const v of value) {
    if (typeof v !== "string" || !known.has(v) || out.indexOf(v) !== -1) continue
    out.push(v)
  }
  return out.length > 1 ? out : null
}

function sanitizeSettings(value: unknown): Settings {
  const v = (value && typeof value === "object" ? value : {}) as Partial<Settings>
  const filter: DictateFilter =
    v.dictateFilter === "trigger" || v.dictateFilter === "smart" || v.dictateFilter === "all"
      ? v.dictateFilter
      : DEFAULT_SETTINGS.dictateFilter
  return {
    keywords: sanitizeStringList(v.keywords, DEFAULT_SETTINGS.keywords),
    apps: sanitizeStringList(v.apps, DEFAULT_SETTINGS.apps),
    autoPin: typeof v.autoPin === "boolean" ? v.autoPin : DEFAULT_SETTINGS.autoPin,
    listen: typeof v.listen === "boolean" ? v.listen : DEFAULT_SETTINGS.listen,
    voiceControl: typeof v.voiceControl === "boolean" ? v.voiceControl : DEFAULT_SETTINGS.voiceControl,
    dictateEnabled: typeof v.dictateEnabled === "boolean" ? v.dictateEnabled : DEFAULT_SETTINGS.dictateEnabled,
    dictateFilter: filter,
    cowBareLookup: typeof v.cowBareLookup === "boolean" ? v.cowBareLookup : DEFAULT_SETTINGS.cowBareLookup,
    autoScroll: typeof v.autoScroll === "boolean" ? v.autoScroll : DEFAULT_SETTINGS.autoScroll,
    scrollSpeed: normalizeScrollSpeed(v.scrollSpeed),
    screenRows: normalizeScreenRows(v.screenRows),
    voiceLang: v.voiceLang === "auto" ? "auto" : "ko",
  }
}

async function loadState(s: TypedMiniappSession<Channels>): Promise<void> {
  try {
    const raw = await s.storage.get(STORAGE_KEY)
    if (!raw) {
      await loadCowDbStore(s)
      return
    }
    const parsed = JSON.parse(raw) as Partial<AppState>
    const base = freshState()
    const items: ChecklistItem[] = []
    if (Array.isArray(parsed.items)) {
      for (const it of parsed.items) {
        if (!it || typeof it.text !== "string") continue
        const text = it.text.trim()
        if (!text) continue
        items.push({
          id: typeof it.id === "string" && it.id ? it.id : newId("i"),
          text,
          done: it.done === true,
        })
      }
    }
    const notifications: PickleNotification[] = []
    if (Array.isArray(parsed.notifications)) {
      for (const n of parsed.notifications) {
        if (!n || typeof n !== "object") continue
        if (typeof n.id !== "string") continue
        notifications.push({
          id: n.id,
          app: typeof n.app === "string" ? n.app : "",
          packageName: typeof n.packageName === "string" ? n.packageName : "",
          title: typeof n.title === "string" ? n.title : "",
          content: typeof n.content === "string" ? n.content : "",
          timestamp: typeof n.timestamp === "number" ? n.timestamp : 0,
          matchedBy: n.matchedBy === "keyword" ? "keyword" : "app",
          items: Array.isArray(n.items)
            ? n.items
                .filter((x) => x && typeof x.text === "string")
                .map((x) => ({id: typeof x.id === "string" ? x.id : newId("n"), text: x.text, done: x.done === true}))
            : [],
        })
        if (notifications.length >= MAX_NOTIFICATIONS) break
      }
    }
    const notes: DictationNote[] = []
    if (Array.isArray(parsed.notes)) {
      for (const n of parsed.notes) {
        if (!n || typeof n !== "object") continue
        const rawText = typeof n.text === "string" ? n.text.trim() : ""
        if (!rawText) continue
        notes.push({
          id: typeof n.id === "string" && n.id ? n.id : newId("d"),
          text: rawText,
          ts: typeof n.ts === "number" && n.ts > 0 ? n.ts : Date.now(),
        })
        if (notes.length >= MAX_NOTES) break
      }
    }
    // v1.6.0 — separate memo collection ("메모 …" command lines).
    const memos: MemoNote[] = []
    if (Array.isArray(parsed.memos)) {
      for (const m of parsed.memos) {
        if (!m || typeof m !== "object") continue
        const rawText = typeof m.text === "string" ? m.text.trim() : ""
        if (!rawText) continue
        memos.push({
          id: typeof m.id === "string" && m.id ? m.id : newId("m"),
          text: rawText,
          ts: typeof m.ts === "number" && m.ts > 0 ? m.ts : Date.now(),
        })
        if (memos.length >= MAX_MEMOS) break
      }
    }
    // v1.6.0 — cow lookup log (🔍 조회 내역), newest first.
    const lookupHistory: LookupEntry[] = []
    if (Array.isArray(parsed.lookupHistory)) {
      for (const l of parsed.lookupHistory) {
        if (!l || typeof l !== "object") continue
        const entry = sanitizeLookupEntry(l, lookupHistory.length)
        if (!entry) continue
        lookupHistory.push(entry)
        if (lookupHistory.length >= MAX_LOOKUPS) break
      }
    }
    const settings = sanitizeSettings(parsed.settings ?? base.settings)
    // v1.4.0 — one-time migration: v1.3.0's stored default was trigger; move it
    // to the new default smart (기록·감정·수정만 (자동)) unless the user picks again.
    try {
      const migrated = await s.storage.get(FILTER_MIGRATION_KEY)
      if (!migrated) {
        if (settings.dictateFilter === "trigger") settings.dictateFilter = DEFAULT_SETTINGS.dictateFilter
        await s.storage.set(FILTER_MIGRATION_KEY, "1")
      }
    } catch {
      // storage unavailable → keep the stored settings as they are
    }
    state = {
      title: typeof parsed.title === "string" ? parsed.title : "",
      items,
      page: typeof parsed.page === "number" && parsed.page >= 0 ? Math.floor(parsed.page) : 0,
      visible: parsed.visible !== false,
      notes,
      memos,
      lookupHistory,
      notesPage: typeof parsed.notesPage === "number" && parsed.notesPage >= 0 ? Math.floor(parsed.notesPage) : 0,
      notesPages: 1,
      sourceId: typeof parsed.sourceId === "string" ? parsed.sourceId : null,
      notifications,
      settings,
      // v1.6.1 — pasted order before "정렬" so "원래대로" can restore it.
      originalOrder: sanitizeOriginalOrder(parsed.originalOrder, items),
      lastChecked: parsed.lastChecked && typeof parsed.lastChecked.id === "string" ? parsed.lastChecked : null,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      pages: 1,
      pageSize,
      // v1.5.0 — "농장 김창호" 로 정한 활성 농장 (조회할 때 이 농장을 우선 매칭).
      activeFarm:
        typeof parsed.activeFarm === "string" && parsed.activeFarm.trim() ? parsed.activeFarm.trim() : null,
      doc: null,
      scroll: null,
    }
    clampPage()
    clampNotesPage()
  } catch (err) {
    console.warn("[pickle-g2] loadState failed, starting fresh", err)
    state = freshState()
  }

  // v1.1.0 — 개체 이력 DB는 session.storage에만 저장된 폰 로컬 JSON에서 불러온다.
  await loadCowDbStore(s)
}

/** v1.1.0 — read the cow history DB saved in phone storage (never bundled). */
async function loadCowDbStore(s: TypedMiniappSession<Channels>): Promise<void> {
  cowDb = null
  state.cowDb = null
  state.history = null
  state.cowDbError = undefined
  try {
    const dbRaw = await s.storage.get(COWDB_KEY)
    if (dbRaw) {
      const parsedDb = parseCowDb(dbRaw)
      if (parsedDb.ok) {
        cowDb = parsedDb.db
        state.cowDb = {count: parsedDb.db.cows.length, updatedAt: parsedDb.db.updatedAt}
      } else {
        state.cowDbError = `저장된 DB를 읽지 못했습니다: ${parsedDb.error}`
      }
    }
  } catch (err) {
    console.warn("[pickle-g2] cow DB load failed", err)
  }
}

// ---------------------------------------------------------------------------
// Checklist actions
// ---------------------------------------------------------------------------

function setItemsFromParsed(
  title: string,
  lines: ParsedLine[],
  sourceId: string | null,
  carryFrom?: ChecklistItem[],
): void {
  const prevDone = new Map<string, boolean>()
  if (carryFrom) {
    for (const it of carryFrom) prevDone.set(it.text, it.done)
  }
  state.items = lines.map((ln) => ({
    id: newId("i"),
    text: ln.text,
    done: ln.done || prevDone.get(ln.text) === true,
  }))
  state.title = title
  state.sourceId = sourceId
  // v1.6.1 — a new list paste/notification starts from its own order (no old pre-sort copy).
  state.originalOrder = null
  state.page = 0
  state.visible = true
  state.lastChecked = null
  // v1.2.0: a freshly pushed list/notification takes the screen back from a doc/history overlay.
  state.doc = null
  state.history = null
  clearVoiceFlash()
  resetScroll()
  retryCount = 0
}

function pageRange(): {start: number; end: number} {
  const cap = checklistCap()
  const start = state.page * cap
  return {start, end: Math.min(state.items.length, start + cap)}
}

/**
 * "다음 페이지" / "이전 페이지": move the checklist page when the list has
 * several pages; otherwise step back / forward through older dictation
 * windows (notesPage 0 is always the newest window).
 */
function stepPages(direction: "next" | "prev"): {changed: boolean; label: string} {
  const pages = pageCount()
  if (pages > 1) {
    const prev = state.page
    state.page = direction === "next" ? (state.page + 1) % pages : (state.page - 1 + pages) % pages
    if (state.page !== prev) {
      resetScroll()
      return {changed: true, label: `${direction === "next" ? "다음" : "이전"} 페이지 ${state.page + 1}/${pages}`}
    }
  }
  const nPages = notesPageCount()
  if (nPages > 1) {
    const prev = state.notesPage
    if (direction === "next" && state.notesPage < nPages - 1) state.notesPage += 1
    else if (direction === "prev" && state.notesPage > 0) state.notesPage -= 1
    if (state.notesPage !== prev) {
      resetScroll()
      return {changed: true, label: `받아쓰기 ${state.notesPage + 1}/${nPages}쪽`}
    }
  }
  return {changed: false, label: ""}
}

function nextPage(): void {
  if (stepPages("next").changed) void sync()
}

function prevPage(): void {
  if (stepPages("prev").changed) void sync()
}

/**
 * v1.2.0 — single tap checks the first unchecked item visible in the current
 * scroll window; when every visible item is done (or none is on screen) it
 * falls back to the first unchecked item on this checklist page.
 */
function checkNextOnPage(): void {
  if (!state.visible || state.items.length === 0) return
  const order: number[] = []
  const view = buildGlassView()
  if (view && view.kind === "board") {
    const visible = view.rows.slice(view.info.row, view.info.row + view.viewport)
    for (const r of visible) {
      if (typeof r.item === "number" && order.indexOf(r.item) === -1) order.push(r.item)
    }
  }
  const {start, end} = pageRange()
  for (let i = start; i < end; i++) {
    if (order.indexOf(i) === -1) order.push(i)
  }
  for (const idx of order) {
    const it = state.items[idx] as ChecklistItem | undefined
    if (it && !it.done) {
      it.done = true
      state.lastChecked = {id: it.id, at: Date.now()}
      void sync()
      return
    }
  }
}

function undoLastCheck(): void {
  const last = state.lastChecked
  if (!last) return
  const it = state.items.find((x) => x.id === last.id)
  if (it && it.done) {
    it.done = false
    state.lastChecked = null
    void sync()
  }
}

function toggleVisible(): void {
  state.visible = !state.visible
  if (state.visible) retryCount = 0
  void sync()
}

// ---------------------------------------------------------------------------
// v1.6.1 — checklist order controls ("정렬" / "원래대로")
// ---------------------------------------------------------------------------

/**
 * Sort the checklist by the 4-digit cow number (ascending). The pasted order is
 * kept once in state.originalOrder (until "원래대로", new paste or "새로 시작")
 * so repeated sorts never overwrite it.
 */
function applyChecklistSort(): {ok: boolean; numbered: number; changed: boolean} {
  if (state.items.length === 0) return {ok: false, numbered: 0, changed: false}
  const res = sortChecklistByNumber(state.items)
  if (res.numbered === 0) return {ok: false, numbered: 0, changed: false}
  if (!state.originalOrder || state.originalOrder.length === 0) {
    state.originalOrder = state.items.map((it) => it.id)
  }
  state.items = res.items
  state.page = 0
  resetScroll()
  return {ok: true, numbered: res.numbered, changed: res.changed}
}

/** Restore the order kept in state.originalOrder; items checked/deleted afterwards keep their state. */
function applyChecklistRestore(): boolean {
  const order = state.originalOrder
  if (!order || order.length === 0) return false
  const pending = new Map<string, ChecklistItem>()
  for (const it of state.items) pending.set(it.id, it)
  const restored: ChecklistItem[] = []
  for (const id of order) {
    const it = pending.get(id)
    if (it) {
      restored.push(it)
      pending.delete(id)
    }
  }
  // Items that somehow are not in the saved order stay at the end.
  for (const it of state.items) {
    if (pending.has(it.id)) restored.push(it)
  }
  state.items = restored
  state.originalOrder = null
  state.page = 0
  resetScroll()
  return true
}

/**
 * v1.6.1 — "정렬" / "원래대로" (glasses voice or the phone checklist buttons).
 * Never stored as dictation/memo/lookup; flashes a 2.5s banner in the glasses
 * header ("✓ 숫자 오름차순 정렬" / "✓ 원래 순서로 복구") and redraws the checklist.
 */
async function runSortCommand(cmd: "sort" | "restore"): Promise<void> {
  state.doc = null
  state.history = null
  if (cmd === "sort") {
    const res = applyChecklistSort()
    if (!res.ok) {
      state.lastVoice = state.items.length === 0 ? "정렬할 체크리스트 없음" : "정렬할 번호 없음"
      await sync(false)
      return
    }
    state.visible = true
    retryCount = 0
    clearVoiceFlash()
    setVoiceFlash("✓ 숫자 오름차순 정렬", "banner", SORT_FLASH_MS)
    state.lastVoice = res.changed
      ? `✓ 숫자 오름차순 정렬 · ${res.numbered}개 항목`
      : `이미 번호순 · ${res.numbered}개 항목`
    await sync()
    return
  }
  if (!applyChecklistRestore()) {
    state.lastVoice = "복구할 원래 순서 없음"
    await sync(false)
    return
  }
  state.visible = true
  retryCount = 0
  clearVoiceFlash()
  setVoiceFlash("✓ 원래 순서로 복구", "banner", SORT_FLASH_MS)
  state.lastVoice = `✓ 원래 순서로 복구 · ${state.items.length}개 항목`
  await sync()
}

// ---------------------------------------------------------------------------
// Field dictation actions (현장 받아쓰기)
// ---------------------------------------------------------------------------

function appendNote(text: string): DictationNote | null {
  const t = text.trim()
  if (!t) return null
  const note: DictationNote = {id: newId("d"), text: t, ts: Date.now()}
  state.notes.push(note)
  if (state.notes.length > MAX_NOTES) state.notes = state.notes.slice(state.notes.length - MAX_NOTES)
  // Auto-scroll: every new line snaps the glasses back to the newest window.
  state.notesPage = 0
  // v1.4.0 — a stored line clears the stale "filtered" hint and any listening flash
  // (the caller renders right after, showing the new 📝 line at the bottom).
  state.voiceFiltered = null
  clearVoiceFlash()
  if (!state.doc && !state.history) snapScrollToBottom()
  return note
}

function notesPlainText(): string {
  return state.notes.map((n) => n.text).join("\n")
}

/**
 * v1.6.0 — append one "메모 …" line to the separate memo collection (🗒 메모 모음).
 * It never mixes into state.notes (farm records); the newest memo window snaps
 * back on the glasses so the saved line shows at the bottom as `🗒 …`.
 */
function appendMemo(text: string): MemoNote | null {
  const t = text.trim()
  if (!t) return null
  if (!Array.isArray(state.memos)) state.memos = []
  const memo: MemoNote = {id: newId("m"), text: t, ts: Date.now()}
  state.memos.push(memo)
  if (state.memos.length > MAX_MEMOS) state.memos = state.memos.slice(state.memos.length - MAX_MEMOS)
  state.voiceFiltered = null
  clearVoiceFlash()
  if (!state.doc && !state.history) snapScrollToBottom()
  return memo
}

function memosPlainText(): string {
  return state.memos.map((m) => m.text).join("\n")
}

function lookupsPlainText(): string {
  return state.lookupHistory.map((l) => lookupCopyText(l)).join("\n")
}

/**
 * v1.0.6 — text sent by the glasses voice command "피클로 보내". Same lines as
 * the UI share, prefixed with the checklist title (`[여성일]`) when there is one
 * so Pickle knows which visit the notes belong to.
 */
function voiceShareText(): string {
  const body = notesPlainText()
  const title = state.title.trim()
  return title ? `[${title}]\n${body}` : body
}

/**
 * v1.4.0 — after "새로 시작" the board is empty but stays ON: the idle board
 * shows immediately, with `✓ 화면 비움 · 새로 시작` in its header for 2 seconds
 * (then the normal `피클 G2 · 🎙…` header returns on the same idle board).
 */
async function flashClearedBoard(): Promise<void> {
  const s = session
  if (!s) return
  clearVoiceFlash()
  if (!state.visible) {
    await renderGlasses(true)
    return
  }
  setVoiceFlash("✓ 화면 비움 · 새로 시작", "banner", 2000)
  retryCount = 0
  cancelScheduledRetry()
  await renderGlasses(true)
}

function deleteLastNote(): boolean {
  const lastNote = state.notes[state.notes.length - 1]
  const lastMemo = state.memos[state.memos.length - 1]
  if (!lastNote && !lastMemo) return false
  // v1.6.0 — "방금 삭제" removes whichever dictated line (note or memo) is newest.
  const removeMemo = !!lastMemo && (!lastNote || lastMemo.ts >= lastNote.ts)
  let removed: {text: string}
  if (removeMemo) {
    removed = state.memos.pop() as MemoNote
  } else {
    removed = state.notes.pop() as DictationNote
    clampNotesPage()
  }
  if (!state.doc && !state.history) snapScrollToBottom()
  state.lastVoice = `${removeMemo ? "방금 메모 삭제" : "방금 받아쓰기 삭제"}: ${shortLabel(removed.text)}`
  void sync()
  return true
}

// ---------------------------------------------------------------------------
// Voice commands (glasses microphone → session.transcription)
// ---------------------------------------------------------------------------

let voiceUnsub: (() => void) | null = null
// v1.3.0 — live diagnostics for the phone: which stream is held + last event.
let voiceMode: VoiceMode = ""
let voiceSubKey: "ko" | "auto" | "" = ""
let voiceError: string | undefined
let voiceLastAt: number | undefined
let voiceLastText: string | undefined
let voiceLastFinal: boolean | undefined

function voiceSnapshot(): VoiceDiagnostics {
  const want = state.settings.voiceControl === true
  const subscribed = voiceUnsub !== null
  return {
    mode: voiceMode,
    state: subscribed ? "subscribed" : want ? "failed" : "off",
    subscribed,
    lastAt: voiceLastAt,
    lastText: voiceLastText,
    lastFinal: voiceLastFinal,
    error: voiceError,
  }
}

function shortLabel(text: string): string {
  const t = text.trim()
  return t.length > 14 ? `${t.slice(0, 14)}…` : t
}

// ---------------------------------------------------------------------------
// v1.1.0 — 개체 이력 조회 (cowDb)
// ---------------------------------------------------------------------------

function checklistHasNumber(number: string): boolean {
  return findItemIndexesByNumber([number], state.items).length > 0
}

/** v1.6.0 — validate one stored lookup log entry (🔍 조회 내역 is persisted in state). */
function sanitizeLookupEntry(value: unknown, index: number): LookupEntry | null {
  if (!value || typeof value !== "object") return null
  const v = value as Partial<LookupEntry>
  const n = typeof v.n === "string" ? v.n.trim() : ""
  if (!n) return null
  const matches: CowRecord[] = []
  if (Array.isArray(v.matches)) {
    for (const m of v.matches) {
      if (!m || typeof m !== "object") continue
      const c = m as Partial<CowRecord>
      if (typeof c.n !== "string" || !c.n) continue
      matches.push({
        id: typeof c.id === "string" && c.id ? c.id : `${String(c.f || "")}_${c.n}`,
        f: typeof c.f === "string" ? c.f : "",
        n: c.n,
        full: typeof c.full === "string" ? c.full : "",
        ai: typeof c.ai === "string" ? c.ai : "",
        r: typeof c.r === "number" && c.r > 0 ? Math.floor(c.r) : 0,
        p: typeof c.p === "string" ? c.p : "",
        k: typeof c.k === "string" ? c.k : "",
        m: typeof c.m === "string" ? c.m : "",
      })
      if (matches.length >= 4) break
    }
  }
  const totalNum = Number(v.total)
  return {
    id: typeof v.id === "string" && v.id ? v.id : newId(`l${index}_`),
    n,
    farm: typeof v.farm === "string" && v.farm.trim() ? v.farm.trim() : null,
    at: typeof v.at === "number" && v.at > 0 ? v.at : Date.now(),
    total: Number.isFinite(totalNum) && totalNum >= 0 ? Math.floor(totalNum) : matches.length,
    summary: typeof v.summary === "string" ? v.summary : "",
    matches,
    via: v.via === "phone" ? "phone" : "voice",
  }
}

/**
 * v1.6.0 — add one cow lookup to state.lookupHistory (newest first, max 50).
 * The same number + farm looked up again within LOOKUP_DEDUP_MS updates the
 * newest entry instead of piling up duplicates (e.g. a repeated voice lookup).
 */
function recordLookup(view: HistoryView, via: "voice" | "phone"): LookupEntry | null {
  if (view.noDb) return null
  if (!Array.isArray(state.lookupHistory)) state.lookupHistory = []
  const today = todayISO()
  const farm = view.matches.length === 1 ? view.matches[0]?.f || view.farm || null : view.farm || null
  const entry: LookupEntry = {
    id: newId("l"),
    n: view.n,
    farm,
    at: view.at || Date.now(),
    total: view.total,
    summary: lookupSummaryLine(view.matches, view.total, today),
    matches: view.matches.slice(0, 4),
    via,
  }
  const top = state.lookupHistory[0]
  if (
    top &&
    top.n === entry.n &&
    (top.farm || null) === (entry.farm || null) &&
    entry.at >= top.at &&
    entry.at - top.at < LOOKUP_DEDUP_MS
  ) {
    const updated: LookupEntry = {...entry, id: top.id}
    state.lookupHistory[0] = updated
    return updated
  }
  state.lookupHistory.unshift(entry)
  if (state.lookupHistory.length > MAX_LOOKUPS) state.lookupHistory = state.lookupHistory.slice(0, MAX_LOOKUPS)
  return entry
}

/** v1.6.0 — rebuild the glasses history view from a stored lookup log entry. */
function historyViewFromLookup(entry: LookupEntry): HistoryView {
  const today = todayISO()
  return {
    n: entry.n,
    farm: entry.farm,
    matches: entry.matches,
    total: entry.total,
    at: Date.now(),
    lines: historyLines({n: entry.n, farm: entry.farm, matches: entry.matches, total: entry.total}, today),
  }
}

/** v1.6.0 — copy text for one lookup log entry (number + farm + summary). */
function lookupCopyText(entry: LookupEntry): string {
  const head = `🐂 ${entry.n}${entry.farm ? ` · ${entry.farm}` : ""}`
  return entry.summary ? `${head}\n${entry.summary}` : head
}

/** Look up a cow number and pin its history on the glasses (or a no-DB / no-match message). */
async function showCowHistory(
  number: string,
  farm?: string | null,
  opts?: {preferFarm?: boolean; via?: "voice" | "phone"; record?: boolean},
): Promise<void> {
  const n = (number || "").trim()
  const today = todayISO()
  const farmName = (farm || "").trim() || null
  let view: HistoryView
  if (!cowDb) {
    view = {
      n,
      farm: farmName,
      matches: [],
      total: 0,
      noDb: true,
      at: Date.now(),
      lines: historyLines({n, farm: farmName, matches: [], total: 0, noDb: true}, today),
    }
    state.lastVoice = "이력 DB 없음 · 폰에서 파일 불러오기"
  } else {
    let res = searchCows(cowDb, n, farmName, 4)
    let usedFarm = farmName
    // v1.5.0 — 활성 농장(🏠)을 우선 매칭하다가 없으면 전체 농장에서 다시 찾는다.
    if (res.total === 0 && opts?.preferFarm && farmName) {
      const all = searchCows(cowDb, n, null, 4)
      if (all.total > 0) {
        res = all
        usedFarm = null
      }
    }
    view = {
      n,
      farm: usedFarm,
      matches: res.matches,
      total: res.total,
      at: Date.now(),
      lines: historyLines({n, farm: usedFarm, matches: res.matches, total: res.total}, today),
    }
    if (res.total === 0) {
      state.lastVoice = usedFarm ? `이력: ${n} · ${usedFarm} 등록된 개체 없음` : `이력: ${n} 등록된 개체 없음`
    } else {
      state.lastVoice = `이력: ${n} · ${res.total}건${usedFarm ? ` · ${usedFarm}` : ""}`
    }
  }
  state.history = view
  state.doc = null
  state.visible = true
  retryCount = 0
  clearVoiceFlash()
  resetScroll()
  // v1.6.0 — every lookup (voice or phone) lands in the 🔍 조회 내역 log.
  if (opts?.record !== false) recordLookup(view, opts?.via || "voice")
  await sync()
}

function closeCowHistory(): void {
  if (!state.history) return
  state.history = null
  state.lastVoice = "이력 닫기 · 보드 복귀"
  resetScroll()
  void sync()
}

// ---------------------------------------------------------------------------
// v1.2.0 — 📄 긴 글 / 피클 답변 overlay + scroll controls
// ---------------------------------------------------------------------------

const DOC_MAX_CHARS = 8000

/** Pin long text (a Pickle answer, memo…) on the glasses; wraps + auto-scrolls. */
async function showDoc(text: string, title?: string): Promise<void> {
  const body = (text || "").replace(/\r\n?/g, "\n").trim().slice(0, DOC_MAX_CHARS)
  if (!body) return
  const doc: DocView = {title: (title || "").trim().slice(0, 40), text: body, at: Date.now()}
  state.doc = doc
  state.history = null
  state.visible = true
  retryCount = 0
  clearVoiceFlash()
  resetScroll()
  await sync()
}

function closeDoc(): void {
  if (!state.doc) return
  state.doc = null
  state.lastVoice = "긴 글 닫기 · 보드 복귀"
  resetScroll()
  void sync()
}

/** Voice scroll controls: 스크롤 멈춰/켜 · 다음 · 다시 처음 (works on any overlay). */
async function handleScrollCommand(cmd: "scrollOff" | "scrollOn" | "scrollNext" | "scrollTop"): Promise<void> {
  if (cmd === "scrollOff" || cmd === "scrollOn") {
    const on = cmd === "scrollOn"
    state.settings.autoScroll = on
    scrollHold = false
    state.lastVoice = on
      ? `자동 스크롤 켜짐 (${SCROLL_SPEED_LABEL[state.settings.scrollSpeed]})`
      : '자동 스크롤 멈춤 — "다음"으로 한 줄씩'
    await sync()
    return
  }
  const view = buildGlassView()
  if (!view || !view.info.overflow) {
    state.lastVoice = "스크롤할 내용 없음"
    await sync(false)
    return
  }
  const windows = view.info.windows
  if (cmd === "scrollTop") {
    scrollRow = 0
    scrollHold = false
    state.lastVoice = `처음 [1/${windows}]`
  } else {
    stepScroll(1)
    state.lastVoice = `스크롤 [${scrollRow + 1}/${windows}]`
  }
  await sync()
}

/**
 * One final utterance → control command, checklist check/uncheck, or
 * dictated line. Unified (v1.0.4): no "기록 시작 / 기록 끝" switch — the
 * glasses mic always hears both checklist commands and field dictation.
 */
async function handleTranscription(data: TranscriptionData): Promise<void> {
  await stateReady
  if (!data || data.isFinal === false) return
  if (!state.settings.voiceControl) return
  const spoken = (data.text || "").trim()
  if (!spoken) return
  const s = session

  // ── 0a) v1.2.0 — 스크롤 제어는 어떤 화면(긴 글·이력·보드)에서도 먼저 동작 ──
  const scrollCmd = matchDictationCommand(spoken)
  if (isScrollCommand(scrollCmd)) {
    await handleScrollCommand(scrollCmd)
    return
  }

  // ── 0a-2) v1.6.1 — "정렬" / "원래대로": checklist order controls (any screen) ──
  const sortCmd = parseSortCommand(spoken)
  if (sortCmd) {
    await runSortCommand(sortCmd)
    return
  }

  // ── 0b) v1.2.0 — 📄 긴 글 화면: "닫아/목록/체크리스트/복귀"로 닫기 ──────────
  if (state.doc && isHistoryClose(spoken)) {
    state.doc = null
    state.lastVoice = "긴 글 닫기 · 보드 복귀"
    resetScroll()
    await sync()
    return
  }

  // ── 0) v1.1.0 — 이력 보기 화면이 떠 있을 때 ───────────────────────
  if (state.history) {
    if (isHistoryClose(spoken)) {
      state.history = null
      state.lastVoice = "이력 닫기 · 보드 복귀"
      await sync()
      return
    }
    const again = parseCowLookup(spoken, farmNamesOf(cowDb))
    if (again) {
      // 이력 화면에서 번호를 다시 말하면(단독 4자리 포함) 그 개체로 이어서 조회.
      // v1.5.0 — 농장을 안 붙였으면 활성 농장(🏠)을 우선 매칭.
      await showCowHistory(again.number, again.farm || state.activeFarm || null, {
        preferFarm: !again.farm && !!state.activeFarm,
      })
      return
    }
    // 다른 발화는 이력 화면을 닫고 기존 보드에서 처리한다.
    state.history = null
  }

  const res = parseVoice(spoken, state.items)
  const cmd = matchDictationCommand(spoken)

  // ── 0.5) v1.1.0 — 개체 이력 음성 조회 ─────────────────────────────
  // "조회 3745" · "3745 조회" · "이력 3745" · "3745 이력" · "3745번" · "소 3745" ·
  // "농장명 4496" → 조회. "3745"(단독)은 체크리스트에 없고 DB가 있을 때만.
  if (res.intent === null) {
    const lookup = parseCowLookup(spoken, farmNamesOf(cowDb))
    if (lookup) {
      const allowBare =
        !lookup.explicit &&
        cowDb !== null &&
        state.settings.cowBareLookup !== false &&
        !checklistHasNumber(lookup.number)
      if (lookup.explicit || allowBare) {
        // v1.5.0 — "농장 김창호" 로 정한 활성 농장은 농장을 안 붙인 조회에서 우선 매칭.
        await showCowHistory(lookup.number, lookup.farm || state.activeFarm || null, {
          preferFarm: !lookup.farm && !!state.activeFarm,
        })
        return
      }
    }
  }

  // ── 1) Control commands — never stored, independent of the dictation filter ──
  // v1.0.6 "피클로 보내" / "메모 보내": copy every note to the clipboard, then
  // open the phone share sheet (Pickle). Notes are kept until "새로 시작".
  if (cmd === "shareNotes") {
    if (state.notes.length === 0) {
      state.lastVoice = "보낼 메모가 없습니다"
      await sync(false)
      return
    }
    const text = voiceShareText()
    const n = state.notes.length
    let copied = false
    let shared = false
    let cancelled = false
    if (s) {
      try {
        await s.system.copyToClipboard(text)
        copied = true
      } catch (err) {
        console.warn("[pickle-g2] voice copyToClipboard failed", err)
      }
      try {
        const r = await s.system.share({text, title: "현장 받아쓰기"})
        cancelled = r?.cancelled === true
        shared = r?.success !== false && !cancelled
      } catch (err) {
        console.warn("[pickle-g2] voice share failed", err)
      }
    }
    if (shared) state.lastVoice = `피클로 보냄 · ${n}줄 (공유 창 열림)`
    else if (cancelled) state.lastVoice = `공유 취소 · 클립보드에 복사됨 (${n}줄)`
    else if (copied) state.lastVoice = `클립보드에 복사됨 · ${n}줄 (공유 창 실패)`
    else state.lastVoice = "보내기 실패 · 폰에서 피클로 공유해 주세요"
    await sync(false)
    return
  }
  // v1.0.6 "새로 시작" / "화면 비워": checklist + notes both cleared, then a
  // 2-second "✓ 화면 비움 · 새로 시작" banner confirms the wipe on the glasses.
  if (cmd === "clearBoard") {
    state.notes = []
    state.memos = []
    state.notesPage = 0
    state.items = []
    state.title = ""
    state.sourceId = null
    // v1.6.1 — 새로 시작은 정렬 전 순서도 비운다.
    state.originalOrder = null
    state.page = 0
    state.lastChecked = null
    state.doc = null
    state.history = null
    // v1.5.0 — 새로 시작은 새 현장 기록이므로 활성 농장도 해제한다.
    state.activeFarm = null
    resetScroll()
    state.lastVoice = "새로 시작 (화면 비움)"
    await persist()
    pushState()
    await flashClearedBoard()
    return
  }
  if (cmd === "dictateOn" || cmd === "dictateOff") {
    const on = cmd === "dictateOn"
    const changed = state.settings.dictateEnabled !== on
    state.settings.dictateEnabled = on
    state.lastVoice = on
      ? `받아쓰기 켜짐 (${dictateFilterLabel(state.settings.dictateFilter)})`
      : "받아쓰기 꺼짐 — 체크 명령만 들어요"
    await sync(changed)
    return
  }
  if (res.action === "nextPage" || res.action === "prevPage") {
    const r = stepPages(res.action === "nextPage" ? "next" : "prev")
    state.lastVoice = r.changed ? r.label : "이동할 페이지 없음"
    await sync(r.changed)
    return
  }
  if (res.action === "undoLast") {
    const last = state.lastChecked
    const it = last ? state.items.find((x) => x.id === last.id) : undefined
    if (it && it.done) {
      it.done = false
      state.lastChecked = null
      state.lastVoice = `방금 체크 되돌리기: ${shortLabel(it.text)}`
      await sync()
    } else {
      state.lastVoice = "되돌릴 체크 없음"
      await sync(false)
    }
    return
  }
  if (res.action === "hide" || res.action === "show") {
    const wantShow = res.action === "show"
    const changed = state.visible !== wantShow
    state.visible = wantShow
    if (wantShow) retryCount = 0
    state.lastVoice = wantShow ? "화면 표시" : "화면 숨김"
    await sync(changed)
    return
  }
  if (cmd === "deleteLast") {
    if (!deleteLastNote()) {
      state.lastVoice = "지울 받아쓰기 없음"
      await sync(false)
    }
    return
  }

  // ── 1.5) v1.5.0 — "농장 [이름]" · "농장 해제" · "전체 농장": 활성 농장 전환 ──
  // 제어 명령처럼 받아쓰기 필터와 무관하게 항상 동작하고, 메모에는 구분선
  // `=== [농장] ===` 을 한 줄 남긴다 (받아쓰기 ON일 때만).
  // v1.6.0 — "메모 농장 …" 처럼 메모 명령으로 시작한 말은 메모 모음으로 가도록 농장 명령에서 뺀다.
  const farmCmd = isMemoCommand(spoken) ? null : parseFarmCommand(spoken)
  if (farmCmd) {
    if (farmCmd.type === "set") {
      state.activeFarm = farmCmd.farm
      if (state.settings.dictateEnabled) appendNote(`=== ${farmCmd.farm} ===`)
      else clearVoiceFlash()
      state.lastVoice = `🏠 농장: ${farmCmd.farm} — 이제 ${farmCmd.farm} 우선 조회`
    } else {
      const had = state.activeFarm
      state.activeFarm = null
      if (state.settings.dictateEnabled && had) appendNote("=== 전체 농장 ===")
      else clearVoiceFlash()
      state.lastVoice = had ? "🏠 농장 해제 — 전체 농장에서 조회" : "🏠 이미 전체 농장에서 조회 중"
    }
    await sync()
    return
  }

  // ── 2) Checklist check / uncheck — no wake word needed, any filter ─────
  const want = res.intent === "done" ? true : res.intent === "undo" ? false : null
  if (want !== null && res.itemIndexes.length > 0) {
    const labels: string[] = []
    let toggled = 0
    for (const idx of res.itemIndexes) {
      const it = state.items[idx]
      if (!it) continue
      labels.push(shortLabel(it.text))
      if (it.done !== want) {
        it.done = want
        toggled += 1
      }
      if (want) state.lastChecked = {id: it.id, at: Date.now()}
      else if (state.lastChecked && state.lastChecked.id === it.id) state.lastChecked = null
    }
    const parts: string[] = []
    if (labels.length > 0) {
      if (toggled === 0 && want) parts.push(`${labels.join(", ")} 이미 ✓`)
      else parts.push(`${labels.join(", ")} ${want ? "✓" : "□"}`)
    }
    if (want && state.settings.dictateEnabled) {
      // Completion also leaves the line in the dictated record (받아쓰기 ON일 때만).
      const text = normalizeDictation(spoken)
      const note = text ? appendNote(text) : null
      if (note) parts.push(`📝 ${shortLabel(note.text)}`)
    }
    // "취소/해제": uncheck only — never stored as a note.
    state.lastVoice = parts.join(" · ").slice(0, 120)
    await sync()
    return
  }

  // Undo intent with no matching item is still a command — don't store it.
  if (want === false) {
    state.lastVoice = "해제할 항목 없음"
    await sync(false)
    return
  }

  // ── 3) Field dictation (filtered) (+ auto-check a checklist number) ────
  if (!state.settings.dictateEnabled) return
  const dict = classifyDictation(spoken, state.settings.dictateFilter)
  if (!dict) {
    // v1.5.1 — 잡담은 안경 화면에 표시하지 않는다. 폰(받아쓰기 카드)에만 알린다.
    // (v1.4.0은 안경 머리글에 `🎙 필터됨: …` 을 3초 띄웠지만 이제 띄우지 않는다.)
    const label = shortLabel(spoken)
    const hadFlash = voiceFlash !== null && voiceFlash.kind === "interim"
    state.voiceFiltered = {text: label, at: Date.now()}
    state.lastVoice = `🎙 필터됨: ${label} — 잡담 필터(${dictateFilterLabel(state.settings.dictateFilter)}) · 폰에서 "전부 받아쓰기"로 바꿀 수 있어요`
    // 혹시 떠 있던 받아쓰기 미리보기(interim)가 있으면 지우고 원래 머리글로 되돌린다.
    if (hadFlash) {
      clearVoiceFlash()
      await sync()
    } else {
      // 안경은 그대로 — 폰 받아쓰기 카드만 갱신한다.
      await sync(false)
    }
    return
  }

  // v1.6.0 — "메모 …" 명령은 별도 메모 모음(state.memos)에만 저장하고,
  // 체크리스트 자동 체크나 현장 기록(state.notes)에는 손대지 않는다.
  if (dict.kind === "memo") {
    const memo = appendMemo(dict.text)
    if (!memo) return
    state.lastVoice = `🗒 메모: ${shortLabel(memo.text)}`.slice(0, 120)
    await sync()
    return
  }

  const note = appendNote(dict.text)
  if (!note) return

  const autoLabels: string[] = []
  for (const idx of findItemIndexesByNumber(dictationNumbers(dict.text), state.items)) {
    const it = state.items[idx] as ChecklistItem | undefined
    if (it && !it.done) {
      it.done = true
      state.lastChecked = {id: it.id, at: Date.now()}
      autoLabels.push(shortLabel(it.text))
    }
  }
  const parts: string[] = [`받아쓰기: ${shortLabel(note.text)}`]
  if (autoLabels.length > 0) parts.push(`✓ ${autoLabels.join(", ")}`)
  state.lastVoice = parts.join(" · ").slice(0, 120)
  await sync()
}

function dictateFilterLabel(f: DictateFilter): string {
  if (f === "smart") return "기록·감정·수정만 (자동)"
  if (f === "all") return "전부 받아쓰기"
  return '호출어 "기록/메모"'
}

/**
 * Subscribe to the glasses mic only while voice control is on.
 *
 * v1.3.0 — the voice stream stalled on the phone when `configure({languageHints,
 * vocabulary})` was called before subscribing (transcription events never came),
 * while 실시간 번역 worked with a plain `forLanguage("ko-KR")` / `on()` listener.
 * So `configure()` is NOT called any more; we first subscribe with
 * `forLanguage("ko-KR", ...)` (same stream the translate app uses), and only
 * when that is unavailable / throws do we fall back to `on(...)`. The phone can
 * switch the order (한국어 전용 ko-KR ↔ 자동 감지 on) and see 구독 상태 + 마지막 수신.
 */
function updateVoiceSubscription(s: TypedMiniappSession<Channels>): void {
  const want = state.settings.voiceControl === true
  const key: "ko" | "auto" | "" = want ? (state.settings.voiceLang === "auto" ? "auto" : "ko") : ""

  // Settings toggled voiceControl off, or the mic stream mode changed → resubscribe.
  if (voiceUnsub && key !== voiceSubKey) {
    try {
      voiceUnsub()
    } catch {
      // already torn down
    }
    voiceUnsub = null
    voiceMode = ""
    voiceSubKey = ""
  }
  if (!key || voiceUnsub) return

  const onData = (data: TranscriptionData): void => {
    // Any event proves the stream is alive — record it for the phone's 마지막 인식.
    voiceLastAt = Date.now()
    const spoken = data && typeof data.text === "string" ? data.text.trim() : ""
    if (spoken) voiceLastText = spoken
    voiceLastFinal = !!data && data.isFinal !== false
    if (data && data.isFinal === false) {
      // v1.3.0 — interim: shown softly on the phone, never acted on.
      // v1.4.0 — 안경 머리글에도 `🎙 {듣는 중인 문구}`를 바로 4초 보여 준다.
      // v1.5.1 — 안경에는 받아쓰기로 저장될 말(필터 통과)만 보여 준다. 잡담은 띄우지 않는다.
      // v1.6.0 — 메모 명령 중간 결과는 `🎙 메모: …` 로 미리 보여 준다.
      if (spoken && state.settings.voiceControl) {
        state.lastVoice = `🎙 듣는 중: ${shortLabel(spoken)}`
        // v1.6.1 — 정렬 제어 명령은 받아쓰기가 아니라 안경 미리보기를 띄우지 않는다.
        const preview =
          state.settings.dictateEnabled && !parseSortCommand(spoken)
            ? classifyDictation(spoken, state.settings.dictateFilter)
            : null
        if (preview) {
          setVoiceFlash(preview.kind === "memo" ? `메모: ${preview.text}` : preview.text, "interim", VOICE_FLASH_INTERIM_MS)
          void renderGlasses(true)
        } else if (voiceFlash && voiceFlash.kind === "interim") {
          // 직전에 떠 있던 받아쓰기 미리보기만 지우고 원래 머리글로 돌아간다 (배너는 유지).
          clearVoiceFlash()
          void renderGlasses(true)
        } else {
          // 안경 화면은 그대로 — 폰의 마지막 인식만 갱신한다.
          pushState()
        }
      }
      return
    }
    void handleTranscription(data).catch((err) => {
      console.warn("[pickle-g2] voice command failed", err)
    })
  }

  voiceError = undefined
  voiceMode = ""
  voiceSubKey = key
  const tryForLanguage = (): boolean => {
    try {
      const t = s.transcription as unknown as {
        forLanguage?: (lang: string, cb: (data: TranscriptionData) => void) => () => void
      }
      if (typeof t.forLanguage !== "function") return false
      voiceUnsub = t.forLanguage("ko-KR", onData)
      voiceMode = "ko-KR"
      return !!voiceUnsub
    } catch (err) {
      console.warn("[pickle-g2] transcription.forLanguage(ko-KR) failed", err)
      voiceError = err instanceof Error ? err.message : String(err)
      voiceUnsub = null
      return false
    }
  }
  const tryOn = (): boolean => {
    try {
      if (typeof s.transcription.on !== "function") return false
      voiceUnsub = s.transcription.on(onData)
      voiceMode = "auto"
      return !!voiceUnsub
    } catch (err) {
      console.warn("[pickle-g2] transcription.on failed", err)
      voiceError = err instanceof Error ? err.message : String(err)
      voiceUnsub = null
      return false
    }
  }

  const ok = key === "ko" ? tryForLanguage() || tryOn() : tryOn() || tryForLanguage()
  if (ok) {
    // Fresh listener: last-received resets so a stale timestamp cannot mislead.
    voiceLastAt = undefined
    voiceLastText = undefined
    voiceLastFinal = undefined
    voiceError = undefined
  } else {
    voiceSubKey = ""
    if (!voiceError) voiceError = "음성 구독을 만들지 못했습니다"
  }
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

async function handleNotification(n: PhoneNotificationData): Promise<void> {
  await stateReady
  if (!state.settings.listen) return

  const kind = matchNotification(n.app || "", n.packageName || "", n.title || "", n.content || "", state.settings)
  if (!kind) return

  const parsed = parseNotification(n.title || "", n.content || "")
  const timestamp = typeof n.timestamp === "number" && n.timestamp > 0 ? n.timestamp : Date.now()
  const id = n.notificationId || `ts-${timestamp}`

  const entry: PickleNotification = {
    id,
    app: n.app || "",
    packageName: n.packageName || "",
    title: n.title || "",
    content: (n.content || "").slice(0, 4000),
    timestamp,
    matchedBy: kind,
    items: parsed.items.map((ln, i) => ({id: `n-${i}`, text: ln.text, done: ln.done})),
  }

  const others = state.notifications.filter((x) => x.id !== id)
  state.notifications = [entry, ...others].slice(0, MAX_NOTIFICATIONS)

  if (state.settings.autoPin && parsed.items.length > 0) {
    const sourceId = `notif:${id}`
    // Same notification reposted: keep the checks the user already made.
    const carry = state.sourceId === sourceId ? state.items : undefined
    setItemsFromParsed(parsed.title, parsed.items, sourceId, carry)
  }

  await sync()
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

  s.ui.handle("setText", async ({text, title}) => {
    await stateReady
    const parsed = parseChecklist(text || "")
    if (parsed.lines.length === 0) return cloneState()
    const finalTitle = (title || "").trim() || parsed.heading || "체크리스트"
    setItemsFromParsed(finalTitle, parsed.lines, "manual")
    return sync()
  })

  s.ui.handle("toggleItem", async ({id}) => {
    await stateReady
    const it = state.items.find((x) => x.id === id)
    if (it) {
      it.done = !it.done
      state.lastChecked = it.done ? {id: it.id, at: Date.now()} : null
    }
    return sync()
  })

  s.ui.handle("removeItem", async ({id}) => {
    await stateReady
    const before = state.items.length
    state.items = state.items.filter((x) => x.id !== id)
    if (state.items.length !== before) state.lastChecked = null
    return sync()
  })

  s.ui.handle("setPage", async ({page}) => {
    await stateReady
    const pages = pageCount()
    const p = typeof page === "number" && !Number.isNaN(page) ? Math.floor(page) : 0
    state.page = Math.min(Math.max(p, 0), pages - 1)
    resetScroll()
    return sync()
  })

  s.ui.handle("setVisible", async ({visible}) => {
    await stateReady
    state.visible = visible === true
    if (state.visible) retryCount = 0
    return sync()
  })

  s.ui.handle("clearAll", async () => {
    await stateReady
    state.items = []
    state.title = ""
    state.sourceId = null
    state.originalOrder = null
    state.page = 0
    state.lastChecked = null
    if (state.history) state.history = null
    resetScroll()
    return sync()
  })

  // v1.6.1 — checklist card header buttons ("번호순 정렬" / "원래대로").
  s.ui.handle("sortChecklist", async () => {
    await stateReady
    await runSortCommand("sort")
    return cloneState()
  })

  s.ui.handle("restoreOrder", async () => {
    await stateReady
    await runSortCommand("restore")
    return cloneState()
  })

  s.ui.handle("pinNotification", async ({id}) => {
    await stateReady
    const entry = state.notifications.find((x) => x.id === id)
    if (!entry) return cloneState()
    const lines: ParsedLine[] = entry.items.map((it) => ({text: it.text, done: it.done}))
    if (lines.length === 0) return cloneState()
    const parsedTitle = parseNotification(entry.title, entry.content).title || "피클 체크리스트"
    setItemsFromParsed(parsedTitle, lines, `notif:${entry.id}`)
    return sync()
  })

  s.ui.handle("deleteNotification", async ({id}) => {
    await stateReady
    state.notifications = state.notifications.filter((x) => x.id !== id)
    return sync(false)
  })

  s.ui.handle("setSettings", async ({settings}) => {
    await stateReady
    state.settings = sanitizeSettings(settings)
    updateVoiceSubscription(s)
    return sync()
  })

  s.ui.handle("rerender", async () => {
    await stateReady
    retryCount = 0
    cancelScheduledRetry()
    updateLayout(s)
    // v1.3.0 — a tap on the status badge re-asks the host for its text capacity.
    capacityProbed = false
    updateVoiceSubscription(s)
    return sync()
  })

  // ── Field dictation (현장 받아쓰기) — always on, together with the checklist ─
  s.ui.handle("updateNote", async ({id, text}) => {
    await stateReady
    const note = state.notes.find((n) => n.id === id)
    const t = (text || "").replace(/\s+/g, " ").trim()
    if (note && t) note.text = t
    return sync()
  })

  s.ui.handle("removeNote", async ({id}) => {
    await stateReady
    state.notes = state.notes.filter((n) => n.id !== id)
    clampNotesPage()
    return sync()
  })

  s.ui.handle("clearNotes", async () => {
    await stateReady
    state.notes = []
    state.notesPage = 0
    resetScroll()
    return sync()
  })

  s.ui.handle("setNotesPage", async ({page}) => {
    await stateReady
    const pages = notesPageCount()
    const p = typeof page === "number" && !Number.isNaN(page) ? Math.floor(page) : 0
    state.notesPage = Math.min(Math.max(p, 0), pages - 1)
    resetScroll()
    return sync()
  })

  s.ui.handle("copyNotes", async () => {
    await stateReady
    const text = notesPlainText()
    if (!text) return {ok: false, error: "받아쓴 내용이 없습니다"}
    try {
      await s.system.copyToClipboard(text)
      return {ok: true}
    } catch (err) {
      console.warn("[pickle-g2] system.copyToClipboard failed", err)
      return {ok: false, error: err instanceof Error ? err.message : String(err)}
    }
  })

  // ── v1.6.0 메모 모음 ("메모 …" 명령 전용 — 현장 기록과 분리) ────────
  s.ui.handle("updateMemo", async ({id, text}) => {
    await stateReady
    const memo = state.memos.find((m) => m.id === id)
    const t = (text || "").replace(/\s+/g, " ").trim()
    if (memo && t) memo.text = t
    return sync()
  })

  s.ui.handle("removeMemo", async ({id}) => {
    await stateReady
    state.memos = state.memos.filter((m) => m.id !== id)
    return sync()
  })

  s.ui.handle("clearMemos", async () => {
    await stateReady
    state.memos = []
    resetScroll()
    return sync()
  })

  s.ui.handle("copyMemos", async () => {
    await stateReady
    const text = memosPlainText()
    if (!text) return {ok: false, error: "메모가 없습니다"}
    try {
      await s.system.copyToClipboard(text)
      return {ok: true}
    } catch (err) {
      console.warn("[pickle-g2] system.copyToClipboard failed", err)
      return {ok: false, error: err instanceof Error ? err.message : String(err)}
    }
  })

  // ── v1.6.0 🔍 조회 내역 (개체 조회 로그) ──────────────────────
  s.ui.handle("viewLookup", async ({id}) => {
    await stateReady
    const entry = state.lookupHistory.find((l) => l.id === id)
    if (!entry) return cloneState()
    state.history = historyViewFromLookup(entry)
    state.doc = null
    state.visible = true
    retryCount = 0
    clearVoiceFlash()
    resetScroll()
    state.lastVoice = `이력: ${entry.n}${entry.farm ? ` · ${entry.farm}` : ""}`
    return sync()
  })

  s.ui.handle("removeLookup", async ({id}) => {
    await stateReady
    state.lookupHistory = state.lookupHistory.filter((l) => l.id !== id)
    return sync(false)
  })

  s.ui.handle("clearLookups", async () => {
    await stateReady
    state.lookupHistory = []
    return sync(false)
  })

  s.ui.handle("copyLookup", async ({id}) => {
    await stateReady
    const entry = state.lookupHistory.find((l) => l.id === id)
    if (!entry) return {ok: false, error: "조회 내역이 없습니다"}
    try {
      await s.system.copyToClipboard(lookupCopyText(entry))
      return {ok: true}
    } catch (err) {
      console.warn("[pickle-g2] system.copyToClipboard failed", err)
      return {ok: false, error: err instanceof Error ? err.message : String(err)}
    }
  })

  s.ui.handle("copyLookups", async () => {
    await stateReady
    const text = lookupsPlainText()
    if (!text) return {ok: false, error: "조회 내역이 없습니다"}
    try {
      await s.system.copyToClipboard(text)
      return {ok: true}
    } catch (err) {
      console.warn("[pickle-g2] system.copyToClipboard failed", err)
      return {ok: false, error: err instanceof Error ? err.message : String(err)}
    }
  })

  s.ui.handle("shareNotes", async ({title}) => {
    await stateReady
    const text = notesPlainText()
    if (!text) return {ok: false, error: "받아쓴 내용이 없습니다"}
    try {
      const res = await s.system.share({text, title: (title || "").trim() || "현장 받아쓰기"})
      return {ok: res?.success !== false, cancelled: res?.cancelled === true}
    } catch (err) {
      console.warn("[pickle-g2] system.share failed", err)
      return {ok: false, error: err instanceof Error ? err.message : String(err)}
    }
  })

  // ── v1.1.0 개체 이력 DB (폰 UI에서 파일·붙여넣기 → session.storage에만 저장) ──
  s.ui.handle("loadCowDb", async ({text}) => {
    await stateReady
    const parsedDb = parseCowDb(text || "")
    if (!parsedDb.ok) {
      state.cowDbError = parsedDb.error
      pushState()
      return cloneState()
    }
    cowDb = parsedDb.db
    state.cowDb = {count: cowDb.cows.length, updatedAt: cowDb.updatedAt}
    state.cowDbError = undefined
    try {
      await s.storage.set(COWDB_KEY, JSON.stringify(cowDb))
    } catch (err) {
      console.warn("[pickle-g2] cow DB storage.set failed", err)
      state.cowDbError = "저장소에 DB를 저장하지 못했습니다"
    }
    state.lastVoice = `개체 이력 DB 불러옴 · ${cowDb.cows.length}두`
    return sync()
  })

  s.ui.handle("clearCowDb", async () => {
    await stateReady
    cowDb = null
    state.cowDb = null
    state.cowDbError = undefined
    state.history = null
    try {
      await s.storage.delete(COWDB_KEY)
    } catch (err) {
      console.warn("[pickle-g2] cow DB storage.delete failed", err)
    }
    state.lastVoice = "개체 이력 DB 비움"
    return sync()
  })

  s.ui.handle("lookupCow", async ({query}) => {
    await stateReady
    const q = (query || "").trim()
    if (!q) return cloneState()
    const look = parseCowLookup(q, farmNamesOf(cowDb))
    let num = look ? look.number : ""
    // v1.5.0 — 농장을 안 적은 조회는 활성 농장(🏠)을 우선 매칭.
    const explicitFarm = look ? look.farm : null
    const farm = explicitFarm || state.activeFarm || null
    if (!num) {
      const m = /\d{3,4}/.exec(q.replace(/\s+/g, ""))
      num = m ? m[0] : ""
    }
    if (!num) {
      state.cowDbError = "4자리 개체번호를 입력하세요"
      pushState()
      return cloneState()
    }
    await showCowHistory(num, farm, {preferFarm: !explicitFarm && !!state.activeFarm, via: "phone"})
    return cloneState()
  })

  s.ui.handle("closeHistory", async () => {
    await stateReady
    if (state.history) {
      state.history = null
      state.lastVoice = "이력 닫기 · 보드 복귀"
      resetScroll()
    }
    return sync()
  })

  // ── v1.2.0 긴 글 / 피클 답변 · 스크롤 ─────────────────────────────
  s.ui.handle("showDoc", async ({text, title}) => {
    await stateReady
    await showDoc(text || "", title || "")
    return cloneState()
  })

  s.ui.handle("closeDoc", async () => {
    await stateReady
    if (state.doc) {
      state.doc = null
      state.lastVoice = "긴 글 닫기 · 보드 복귀"
      resetScroll()
    }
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
  clearVoiceFlash()
  scrollRow = 0
  scrollHold = false
  scrollPausedByBlock = false
  displayToken = undefined
  // v1.3.0 — a fresh session re-asks the host for its text capacity.
  hostCapacity = null
  capacityProbed = false

  // Register UI handlers before any await, as the SDK advises.
  registerUi(s)

  // Glasses input: touch gestures and (optional) button (unified board).
  s.input.onTouch((touch) => {
    const kind = touch && typeof touch.kind === "string" ? touch.kind : ""
    // v1.2.0 — 긴 글 보기 화면에서는 한 번 탭 = 닫고 보드 복귀.
    if (state.doc) {
      if (kind === "single_tap") closeDoc()
      else if (kind === "long_press") toggleVisible()
      return
    }
    // v1.1.0 — 이력 보기 화면에서는 한 번 탭 = 닫고 보드 복귀.
    if (state.history) {
      if (kind === "single_tap") closeCowHistory()
      else if (kind === "long_press") toggleVisible()
      return
    }
    if (kind === "swipe_up") nextPage()
    else if (kind === "swipe_down") prevPage()
    else if (kind === "single_tap") checkNextOnPage()
    else if (kind === "double_tap") undoLastCheck()
    else if (kind === "long_press") toggleVisible()
    else if (kind === "triple_tap") {
      const changed = state.page !== 0 || state.notesPage !== 0 || scrollRow !== 0
      state.page = 0
      state.notesPage = 0
      resetScroll()
      if (changed) void sync()
    }
  })

  s.input.onButtonPress((press) => {
    if (press && press.pressType === "long") toggleVisible()
    else if (state.doc) closeDoc()
    else if (state.history) closeCowHistory()
    else nextPage()
  })

  // Phone notifications: Pickle / keyword matches.
  s.phone.notifications.on((data) => {
    void handleNotification(data).catch((err) => {
      console.warn("[pickle-g2] notification handling failed", err)
    })
  })

  // Lifecycle
  s.on("ready", () => {
    updateLayout(s)
    updateVoiceSubscription(s)
    void stateReady.then(() => renderGlasses())
  })

  // Capabilities (display width/height/canPosition) often arrive on "ready" or
  // later: whenever they change, re-layout and re-render so the board is not
  // left blank from a render that happened while capabilities.display was null.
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
  clampPage()
  clampNotesPage()
  // A (re)start is a fresh session: drop any listener left from the previous
  // one so the mic subscription is registered on this session too.
  if (voiceUnsub) {
    try {
      voiceUnsub()
    } catch {
      // already torn down
    }
    voiceUnsub = null
  }
  voiceSubKey = ""
  voiceMode = ""
  voiceError = undefined
  updateVoiceSubscription(s)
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

/** Test hook (v1.4.0): end the voice header flash right now, as its timer would. */
export async function expireVoiceFlashForTest(): Promise<void> {
  clearVoiceFlash()
  await renderGlasses(true)
}

/** Test hook: stop every pending timer (scroll / retry / voice flash) so the process can exit. */
export function stopTimersForTest(): void {
  cancelScrollTimer()
  cancelScheduledRetry()
  cancelVoiceFlashTimer()
  voiceFlash = null
}
