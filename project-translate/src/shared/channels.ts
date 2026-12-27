/**
 * Typed channel registry — single source of truth for the names and payload
 * shapes that flow between the background JSContext and the UI WebView of
 * 피클 G2 실시간 번역.
 */

import type {Rpc} from "@mentra/miniapp/ui"
import type {ScrollInfo, ScreenRows, ScrollSpeed} from "./scroll"

export type {ScrollInfo, ScreenRows, ScrollSpeed}

/** What the glasses microphone is hearing: "auto" lets the cloud detect it. */
export type SourceLang = "auto" | "en" | "ja" | "zh" | "es" | "ko"

/** The language the glasses show. */
export type TargetLang = "ko" | "en" | "ja" | "zh"

export interface Settings {
  sourceLang: SourceLang
  targetLang: TargetLang
  /** Put the source-language sentence above its translation (원문\n→ 번역). */
  showOriginal: boolean
  /** Paused: the translation subscription is torn down until resumed. */
  paused: boolean
  /**
   * "영어는 원문 그대로": when on, English speech is shown raw without a
   * translation call. Default false — English is translated to the target
   * language like everything else.
   */
  keepEnglishRaw: boolean
  /** v1.2.0: auto-scroll wrapped translation rows taller than 4 rows (default on). */
  autoScroll: boolean
  /** v1.2.0: scroll speed — slow 4s / normal 2.5s / fast 1.5s per row. */
  scrollSpeed: ScrollSpeed
  /** v1.3.0: 한 화면 줄 수 — "auto" (host capacity / 7) or fixed 5/6/7/8 total rows. */
  screenRows: ScreenRows
}

/** v1.2.0 — what the glasses show right now (for the phone preview). */
export interface ScrollState extends ScrollInfo {
  /** Rows visible in the current window (indicator row excluded). */
  visible: string[]
}

/** Which engine delivered the most recent line (top-of-screen diagnostics). */
export type ReceiveSource = "translation" | "direct" | ""

/** One finalized translation (one utterance). */
export interface TranslationLine {
  id: string
  /** Source-language sentence; "" when the provider did not send it. */
  original: string
  /** Translated sentence. */
  translated: string
  /** Wire tags the cloud reported (e.g. "en-US"). */
  sourceLanguage: string
  targetLanguage: string
  ts: number
}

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
  settings: Settings
  /** Finalized translations, oldest first (the newest is the last element). */
  history: TranslationLine[]
  /** Interim translation being streamed right now ("" when none). */
  liveLine: string
  /** Interim source text of the same utterance ("" when none). */
  liveOriginal: string
  /** One-line subscription status for the UI pill (e.g. "● 번역 중 · 자동 → 한국어"). */
  subscription: string
  /** Most recent receive path: cloud translation stream vs transcription + direct fetch. */
  lastSource: ReceiveSource
  /** Last event feedback (one line for the UI). */
  lastEvent?: string
  /** One-line human-readable glasses display status for the UI badge. */
  displayDebug?: string
  /** Structured detail behind displayDebug (capabilities + last render result). */
  displayDiag?: DisplayDiagnostics
  /** v1.2.0 — current glasses scroll window (computed, not persisted). */
  scroll?: ScrollState | null
  updatedAt: number
}

export interface Channels {
  /** background → UI broadcast of the whole state. */
  state: AppState

  // UI → background RPC (each returns the new state)
  getState: Rpc<Record<string, never>, AppState>
  setSettings: Rpc<{settings: Settings}, AppState>
  togglePause: Rpc<Record<string, never>, AppState>
  toggleShowOriginal: Rpc<Record<string, never>, AppState>
  clearHistory: Rpc<Record<string, never>, AppState>
  /** Force a fresh display.render() (used by the status badge). */
  rerender: Rpc<Record<string, never>, AppState>
  /** v1.2.0 — manually scroll the current glasses view by `delta` rows (+1 next / -1 previous). */
  scrollStep: Rpc<{delta: number}, AppState>
}

declare global {
  // eslint-disable-next-line no-var
  var mentra: import("@mentra/miniapp/ui").MentraTyped<Channels>
}
