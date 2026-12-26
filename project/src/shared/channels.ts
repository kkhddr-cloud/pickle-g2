/**
 * Typed channel registry — single source of truth for the names and payload
 * shapes that flow between the background JSContext and the UI WebView.
 */

import type {Rpc} from "@mentra/miniapp/ui"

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

/** Glasses mode: checklist board, or field dictation. */
export type AppMode = "checklist" | "dictate"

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
  title: string
  items: ChecklistItem[]
  page: number
  visible: boolean
  /** "checklist" (default) or "dictate" (field dictation). */
  mode: AppMode
  /** Dictated lines, oldest first. */
  notes: DictationNote[]
  /** 0 = newest page (last `pageSize` lines), 1 = the chunk before it … */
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
}

export interface Channels {
  /** background → UI broadcast of the whole state. */
  state: AppState

  // UI → background RPC (each returns the new state)
  getState: Rpc<Record<string, never>, AppState>
  setText: Rpc<{text: string; title?: string}, AppState>
  toggleItem: Rpc<{id: string}, AppState>
  removeItem: Rpc<{id: string}, AppState>
  setPage: Rpc<{page: number}, AppState>
  setVisible: Rpc<{visible: boolean}, AppState>
  clearAll: Rpc<Record<string, never>, AppState>
  pinNotification: Rpc<{id: string}, AppState>
  deleteNotification: Rpc<{id: string}, AppState>
  setSettings: Rpc<{settings: Settings}, AppState>
  /** Force a fresh display.render() (used by "안경에 띄우기" / the status badge). */
  rerender: Rpc<Record<string, never>, AppState>

  // Field dictation (현장 받아쓰기) — v1.0.3
  setMode: Rpc<{mode: AppMode}, AppState>
  updateNote: Rpc<{id: string; text: string}, AppState>
  removeNote: Rpc<{id: string}, AppState>
  clearNotes: Rpc<Record<string, never>, AppState>
  setNotesPage: Rpc<{page: number}, AppState>
  /** Copy every dictated line via the host clipboard (session.system.copyToClipboard). */
  copyNotes: Rpc<Record<string, never>, NotesActionResult>
  /** Open the OS share sheet with every dictated line (session.system.share). */
  shareNotes: Rpc<{title?: string}, NotesActionResult>
}

declare global {
  // eslint-disable-next-line no-var
  var mentra: import("@mentra/miniapp/ui").MentraTyped<Channels>
}
