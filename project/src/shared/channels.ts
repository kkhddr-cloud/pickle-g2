/**
 * Typed channel registry — single source of truth for the names and payload
 * shapes that flow between the background JSContext and the UI WebView.
 */

import type {Rpc} from "@mentra/miniapp/ui"
import type {CowDb, CowRecord} from "./cowdb"
import type {ScrollInfo, ScreenRows, ScrollSpeed} from "./scroll"

export type {CowDb, CowRecord, ScrollInfo, ScreenRows, ScrollSpeed}

export interface ChecklistItem {
  id: string
  text: string
  done: boolean
}

/** One dictated line from the glasses mic (현장 받아쓰기). */
export interface DictationNote {
  id: string
  text: string
  ts: number
}

/**
 * v1.6.0 — one "메모 …" line from the glasses mic. Kept apart from farm
 * records (notes) so the phone shows a separate 🗒 메모 모음.
 */
export interface MemoNote {
  id: string
  text: string
  ts: number
}

/** v1.6.0 — one cow lookup log entry (🔍 조회 내역), newest first. */
export interface LookupEntry {
  id: string
  /** 4-digit cow number that was looked up. */
  n: string
  /** Farm shown for this lookup (single match farm, or the farm filter asked for). */
  farm: string | null
  /** When the lookup happened (ms epoch). */
  at: number
  /** Total matches (before the 4-entry cap). */
  total: number
  /** One-line summary: farm · status · KPN · last insemination date/round. */
  summary: string
  matches: CowRecord[]
  /** Where the lookup came from: glasses voice or the phone lookup box. */
  via: "voice" | "phone"
}

/** Outcome of a phone-side copy / share request. */
export interface NotesActionResult {
  ok: boolean
  cancelled?: boolean
  error?: string
}

export interface PickleNotification {
  /** Phone notification id (same notification reposted keeps its id). */
  id: string
  app: string
  packageName: string
  title: string
  content: string
  timestamp: number
  matchedBy: "app" | "keyword"
  items: ChecklistItem[]
}

export interface Settings {
  /** Notification title/body containing any of these wakes the searcher. */
  keywords: string[]
  /** App names or package-name parts treated as Pickle itself. */
  apps: string[]
  /** Pin a matched notification's list on the glasses as soon as it arrives. */
  autoPin: boolean
  /** Listen to phone notifications at all. */
  listen: boolean
  /** Use the glasses microphone (Korean voice commands) to check / undo / move pages. */
  voiceControl: boolean
  /** Record glasses-mic speech as field dictation notes at all (받아쓰기 켜/꺼). */
  dictateEnabled: boolean
  /** Which utterances become notes: wake word only / cow number·farm keyword / everything. */
  dictateFilter: DictateFilter
  /** v1.1.0: with a cow DB loaded, a bare 4-digit number not on the checklist opens its history. */
  cowBareLookup: boolean
  /** v1.2.0: auto-scroll wrapped content taller than one glasses screen (default on). */
  autoScroll: boolean
  /** v1.2.0: scroll speed — slow 4s / normal 2.5s / fast 1.5s per row. */
  scrollSpeed: ScrollSpeed
  /** v1.3.0: 한 화면 줄 수 — "auto" (host capacity / 7) or fixed 5/6/7/8 total rows. */
  screenRows: ScreenRows
  /** v1.3.0: mic stream — "ko" = forLanguage("ko-KR") first, "auto" = transcription.on() first. */
  voiceLang: "ko" | "auto"
}

/** Subscribed transcription stream mode: "ko-KR" = forLanguage, "auto" = on(). */
export type VoiceMode = "ko-KR" | "auto" | ""

/** v1.3.0 — live voice-mic diagnostics shown on the phone (구독 상태 · 마지막 수신). */
export interface VoiceDiagnostics {
  /** Which stream is subscribed: "ko-KR" (forLanguage) or "auto" (on()). */
  mode: VoiceMode
  /** subscribed = listener held; failed = registration threw; off = voiceControl off. */
  state: "subscribed" | "failed" | "off"
  subscribed: boolean
  /** Last transcription event received (interim or final), ms epoch. */
  lastAt?: number
  /** Last recognized raw text (interim or final). */
  lastText?: string
  /** True when the last event was a final utterance. */
  lastFinal?: boolean
  /** Last subscription error message, if any. */
  error?: string
}

/** v1.2.0 — long text / Pickle answer pinned on the glasses (transient overlay). */
export interface DocView {
  title: string
  text: string
  at: number
}

/** v1.2.0 — what the glasses show right now (for the phone preview + paging). */
export interface ScrollState extends ScrollInfo {
  /** Rows visible in the current window (header excluded). */
  visible: string[]
  /** Which overlay is on the glasses: checklist board, cow history, or a long doc. */
  kind: "board" | "history" | "doc"
  /** Fixed header line shown above the window. */
  header: string
}

/** v1.1.0 — loaded cow history DB summary (the DB itself lives in session.storage). */
export interface CowDbInfo {
  count: number
  updatedAt: string
}

/** v1.1.0 — the cow history view currently pinned on the glasses. */
export interface HistoryView {
  /** 4-digit number that was looked up. */
  n: string
  farm: string | null
  matches: CowRecord[]
  total: number
  /** Preformatted glasses lines (built at lookup time). */
  lines: string[]
  at: number
  /** True when a lookup was asked for but no DB is loaded. */
  noDb?: boolean
}

/**
 * v1.0.5 받아쓰기 신호 필터.
 *  - "smart" (v1.4.0 default · v1.4.2/v1.5.0 규칙): 목적 명령어만 — 기록 명령어(기록/메모/피클/저장),
 *    감정 · 수정 · 처치(피지·주사·사이더·지엔) · 비육 · 분만 · 일정 · 농장 [이름].
 *    그러한 명령어가 없는 말(업무 키워드만 있는 "8787 난산" · 숫자 둘만 있는 "3745 1624" ·
 *    인사·잡담·내비 안내·단독 숫자)은 거른다.
 *  - "trigger": only after the wake word 기록 / 메모 / 피클 (chit-chat blocked)
 *  - "all": every final utterance (v1.0.4 behaviour)
 *
 * v1.5.1 — 안경 화면에는 이 필터를 통과해 받아쓰기로 저장될 말만 보인다.
 *  걸러지는 말(잡담·인사·업무 키워드만 있는 말·숫자만)은 듣는 중(interim)에도
 *  저장된 뒤에도 안경에 표시하지 않고 폰 받아쓰기 카드에만 알린다.
 */
export type DictateFilter = "trigger" | "smart" | "all"

export interface DisplayDiagnostics {
  /** Host reported drawable display capabilities (session.capabilities.display). */
  ready: boolean
  width?: number
  height?: number
  canPosition?: boolean
  maxTextElements?: number
  /** Outcome of the last display.render() call ("cleared" = rendered an empty frame). */
  status?: "displayed" | "blocked" | "cleared"
  reason?: string
  degraded?: boolean
  dropped?: string[]
  at?: number
}

export interface AppState {
  title: string
  items: ChecklistItem[]
  page: number
  visible: boolean
  /** Dictated lines, oldest first (the newest window is always shown). */
  notes: DictationNote[]
  /** v1.6.0 — "메모 …" command lines, oldest first (separate from farm notes). */
  memos: MemoNote[]
  /**
   * v1.6.1 — item ids in the order the list was pasted (kept from the first "정렬"
   * until "원래대로", a new list paste or "새로 시작"). null = no sort snapshot.
   */
  originalOrder?: string[] | null
  /** v1.6.0 — cow lookup log, newest first (persisted; 🔍 조회 내역). */
  lookupHistory: LookupEntry[]
  /** 0 = newest window (last N lines, auto-scroll), 1 = the chunk before it … */
  notesPage: number
  /** Computed by the background before it is sent to / loaded by the UI. */
  notesPages: number
  /** "manual" for pasted lists, "notif:<notificationId>" for a pinned notification. */
  sourceId: string | null
  notifications: PickleNotification[]
  settings: Settings
  lastChecked: {id: string; at: number} | null
  updatedAt: number
  /** Computed by the background before it is sent to / loaded by the UI. */
  pages: number
  pageSize: number
  /** Last recognized voice command feedback (one line for the UI). */
  lastVoice?: string
  /** One-line human-readable glasses display status for the UI badge. */
  displayDebug?: string
  /** Structured detail behind displayDebug (capabilities + last render result). */
  displayDiag?: DisplayDiagnostics
  /** v1.1.0 — loaded cow history DB summary (null when none). */
  cowDb?: CowDbInfo | null
  /** v1.1.0 — last cow DB load error (cleared on success). */
  cowDbError?: string
  /** v1.1.0 — cow history overlay shown on the glasses (null = normal board). */
  history?: HistoryView | null
  /** v1.5.0 — "농장 김창호" 로 정한 활성 농장 (조회할 때 이 농장을 우선 매칭, null = 전체 농장). */
  activeFarm?: string | null
  /** v1.2.0 — 📄 긴 글 / 피클 답변 overlay shown on the glasses (null = none). */
  doc?: DocView | null
  /** v1.2.0 — current glasses scroll window (computed, not persisted). */
  scroll?: ScrollState | null
  /** v1.3.0 — voice mic subscription status + last received text/time (computed, not persisted). */
  voice?: VoiceDiagnostics | null
  /** v1.4.0 — last utterance dropped by the dictation filter (transient; phone hint only — v1.5.1: never shown on the glasses). */
  voiceFiltered?: {text: string; at: number} | null
}

export interface Channels {
  /** background → UI broadcast of the whole state. */
  state: AppState

  // UI → background RPC (each returns the new state)
  getState: Rpc<Record<string, never>, AppState>
  setText: Rpc<{text: string; title?: string}, AppState>
  toggleItem: Rpc<{id: string}, AppState>
  removeItem: Rpc<{id: string}, AppState>
  /** v1.6.1 — sort checklist items ascending by cow number (=== group dividers stay in place). */
  sortChecklist: Rpc<Record<string, never>, AppState>
  /** v1.6.1 — restore the order saved before the first sort. */
  restoreOrder: Rpc<Record<string, never>, AppState>
  setPage: Rpc<{page: number}, AppState>
  setVisible: Rpc<{visible: boolean}, AppState>
  clearAll: Rpc<Record<string, never>, AppState>
  pinNotification: Rpc<{id: string}, AppState>
  deleteNotification: Rpc<{id: string}, AppState>
  setSettings: Rpc<{settings: Settings}, AppState>
  /** Force a fresh display.render() (used by "안경에 띄우기" / the status badge). */
  rerender: Rpc<Record<string, never>, AppState>

  // Field dictation (현장 받아쓰기) — always on, together with the checklist
  updateNote: Rpc<{id: string; text: string}, AppState>
  removeNote: Rpc<{id: string}, AppState>
  clearNotes: Rpc<Record<string, never>, AppState>
  setNotesPage: Rpc<{page: number}, AppState>
  /** Copy every dictated line via the host clipboard (session.system.copyToClipboard). */
  copyNotes: Rpc<Record<string, never>, NotesActionResult>
  /** Open the OS share sheet with every dictated line (session.system.share). */
  shareNotes: Rpc<{title?: string}, NotesActionResult>

  // v1.6.0 — 메모 모음 · 조회 내역
  /** Edit one memo line's text. */
  updateMemo: Rpc<{id: string; text: string}, AppState>
  /** Delete one memo line. */
  removeMemo: Rpc<{id: string}, AppState>
  /** Clear every memo line. */
  clearMemos: Rpc<Record<string, never>, AppState>
  /** Copy every memo line via the host clipboard. */
  copyMemos: Rpc<Record<string, never>, NotesActionResult>
  /** Re-open a logged lookup on the glasses (without adding a new log entry). */
  viewLookup: Rpc<{id: string}, AppState>
  /** Delete one lookup log entry. */
  removeLookup: Rpc<{id: string}, AppState>
  /** Clear the whole lookup log. */
  clearLookups: Rpc<Record<string, never>, AppState>
  /** Copy one lookup log entry (number + summary) via the host clipboard. */
  copyLookup: Rpc<{id: string}, NotesActionResult>
  /** Copy every lookup log entry via the host clipboard. */
  copyLookups: Rpc<Record<string, never>, NotesActionResult>

  // v1.1.0 — 개체 이력 DB·조회
  /** Load a cow history DB from JSON text (file/paste) → saved in session.storage only. */
  loadCowDb: Rpc<{text: string}, AppState>
  /** Remove the loaded cow history DB from session.storage. */
  clearCowDb: Rpc<Record<string, never>, AppState>
  /** Look up a 4-digit cow number (optionally with farm) and show its history on the glasses. */
  lookupCow: Rpc<{query: string}, AppState>
  /** Close the history overlay and return to the checklist/dictation board. */
  closeHistory: Rpc<Record<string, never>, AppState>

  // v1.2.0 — 긴 글 / 자동 스크롤
  /** Pin long text (a Pickle answer, memo…) on the glasses — wraps + auto-scrolls. */
  showDoc: Rpc<{text: string; title?: string}, AppState>
  /** Close the long-doc overlay and return to the checklist board. */
  closeDoc: Rpc<Record<string, never>, AppState>
  /** Manually scroll the current glasses view by `delta` rows (+1 next / -1 previous). */
  scrollStep: Rpc<{delta: number}, AppState>
}

declare global {
  // eslint-disable-next-line no-var
  var mentra: import("@mentra/miniapp/ui").MentraTyped<Channels>
}
