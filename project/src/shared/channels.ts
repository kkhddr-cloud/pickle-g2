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
}

export interface AppState {
  title: string
  items: ChecklistItem[]
  page: number
  visible: boolean
  /** "manual" for pasted lists, "notif:<notificationId>" for a pinned notification. */
  sourceId: string | null
  notifications: PickleNotification[]
  settings: Settings
  lastChecked: {id: string; at: number} | null
  updatedAt: number
  /** Computed by the background before it is sent to / loaded by the UI. */
  pages: number
  pageSize: number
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
}

declare global {
  // eslint-disable-next-line no-var
  var mentra: import("@mentra/miniapp/ui").MentraTyped<Channels>
}
