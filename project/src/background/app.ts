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
import type {AppState, Channels, ChecklistItem, DictationNote, DisplayDiagnostics, PickleNotification, Settings} from "../shared/channels"
import {matchNotification, parseChecklist, parseNotification, type ParsedLine} from "../shared/parse"
import {isDictateStart, matchDictationCommand, normalizeDictation, parseVoice} from "../shared/voice"

const STORAGE_KEY = "pickleG2.state.v1"
const MAX_NOTIFICATIONS = 30
const MAX_NOTES = 200
const DICTATE_HEADER = "[현장 받아쓰기]"

const DEFAULT_SETTINGS: Settings = {
  keywords: ["[", "수정", "권영학", "여성일", "체크"],
  apps: ["Pickle", "피클"],
  autoPin: true,
  listen: true,
  voiceControl: true,
}

function defaultSettings(): Settings {
  return {
    keywords: [...DEFAULT_SETTINGS.keywords],
    apps: [...DEFAULT_SETTINGS.apps],
    autoPin: DEFAULT_SETTINGS.autoPin,
    listen: DEFAULT_SETTINGS.listen,
    voiceControl: DEFAULT_SETTINGS.voiceControl,
  }
}

function freshState(): AppState {
  return {
    title: "",
    items: [],
    page: 0,
    visible: true,
    mode: "checklist",
    notes: [],
    notesPage: 0,
    notesPages: 1,
    sourceId: null,
    notifications: [],
    settings: defaultSettings(),
    lastChecked: null,
    updatedAt: Date.now(),
    pages: 1,
    pageSize: 6,
  }
}

let state: AppState = freshState()
let session: TypedMiniappSession<Channels> | null = null
let stateReady: Promise<void> = Promise.resolve()

// Layout (raw device px). Even Realities G2 = 576 x 288.
let canvasW = 576
let canvasH = 288
let headerH = 40
let lineH = 36
let pageSize = 6

let retryCount = 0
let retryTimer: ReturnType<typeof setTimeout> | null = null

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
  const snap = JSON.parse(JSON.stringify(state)) as AppState
  snap.pages = pageCount()
  snap.pageSize = pageSize
  snap.notesPages = notesPageCount()
  return snap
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
  pageSize = Math.max(1, Math.floor((h - headerH - 2) / lineH)) // 6 on 288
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

function pageCount(): number {
  return Math.max(1, Math.ceil(state.items.length / pageSize))
}

function clampPage(): void {
  const pages = pageCount()
  if (state.page > pages - 1) state.page = pages - 1
  if (state.page < 0) state.page = 0
}

function notesPageCount(): number {
  return Math.max(1, Math.ceil(state.notes.length / pageSize))
}

function clampNotesPage(): void {
  const pages = notesPageCount()
  if (state.notesPage > pages - 1) state.notesPage = pages - 1
  if (state.notesPage < 0) state.notesPage = 0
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
 * Draw the current page as ONE text element (id "board"): header line, a
 * line break, then the items. Splitting the board into many positioned
 * elements (header + item-N) can hit the host's element budget or degrade
 * on devices that do not position elements the same way; a single text wall
 * wraps host-side inside one box. No durationMs is passed, so the frame is
 * pinned until we render again or clear with render([]).
 */
async function renderGlasses(notifyUi = true): Promise<void> {
  const s = session
  if (!s) return

  updateLayout(s)

  const dictate = state.mode === "dictate"
  // Checklist with no items has nothing to pin; dictation always shows its
  // header (and a listening hint) so the wearer sees that it is recording.
  const nothingToShow = dictate ? !state.visible : !state.visible || state.items.length === 0
  if (nothingToShow) {
    try {
      const result = await s.display.render([])
      recordDisplayResult(result, true)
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
    if (notifyUi) pushState()
    return
  }

  let lines: string[]
  if (dictate) {
    clampNotesPage()
    const pages = notesPageCount()
    // notesPage 0 = the newest chunk, shown oldest → newest (the last line is
    // what was just dictated).
    const end = Math.max(0, state.notes.length - state.notesPage * pageSize)
    const start = Math.max(0, end - pageSize)
    const slice = state.notes.slice(start, end)
    lines = [`${DICTATE_HEADER}  ${state.notesPage + 1}/${pages}  ✎ ${state.notes.length}`]
    if (slice.length === 0) lines.push("안경 보고 말하면 여기에 받아씁니다")
    for (const note of slice) lines.push(note.text)
  } else {
    clampPage()
    const pages = pageCount()
    const start = state.page * pageSize
    const slice = state.items.slice(start, start + pageSize)
    let done = 0
    for (const it of state.items) if (it.done) done += 1

    const title = state.title.trim() || "체크리스트"
    lines = [`${title}  ${state.page + 1}/${pages}  ✓ ${done}/${state.items.length}`]
    for (const item of slice) {
      lines.push(`${item.done ? "✓" : "□"} ${item.text}`)
    }
  }

  const board: RenderElement = {
    type: "text",
    id: BOARD_ID,
    box: {x: 8, y: 6, w: canvasW - 16, h: canvasH - 12},
    text: lines.join("\n"),
    style: {breakMode: "word"},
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
    console.warn("[pickle-g2] display.render failed", err)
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
    await s.storage.set(STORAGE_KEY, JSON.stringify(state))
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

function sanitizeSettings(value: unknown): Settings {
  const v = (value && typeof value === "object" ? value : {}) as Partial<Settings>
  return {
    keywords: sanitizeStringList(v.keywords, DEFAULT_SETTINGS.keywords),
    apps: sanitizeStringList(v.apps, DEFAULT_SETTINGS.apps),
    autoPin: typeof v.autoPin === "boolean" ? v.autoPin : DEFAULT_SETTINGS.autoPin,
    listen: typeof v.listen === "boolean" ? v.listen : DEFAULT_SETTINGS.listen,
    voiceControl: typeof v.voiceControl === "boolean" ? v.voiceControl : DEFAULT_SETTINGS.voiceControl,
  }
}

async function loadState(s: TypedMiniappSession<Channels>): Promise<void> {
  try {
    const raw = await s.storage.get(STORAGE_KEY)
    if (!raw) return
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
    state = {
      title: typeof parsed.title === "string" ? parsed.title : "",
      items,
      page: typeof parsed.page === "number" && parsed.page >= 0 ? Math.floor(parsed.page) : 0,
      visible: parsed.visible !== false,
      mode: parsed.mode === "dictate" ? "dictate" : "checklist",
      notes,
      notesPage: typeof parsed.notesPage === "number" && parsed.notesPage >= 0 ? Math.floor(parsed.notesPage) : 0,
      notesPages: 1,
      sourceId: typeof parsed.sourceId === "string" ? parsed.sourceId : null,
      notifications,
      settings: sanitizeSettings(parsed.settings ?? base.settings),
      lastChecked: parsed.lastChecked && typeof parsed.lastChecked.id === "string" ? parsed.lastChecked : null,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      pages: 1,
      pageSize,
    }
    clampPage()
    clampNotesPage()
  } catch (err) {
    console.warn("[pickle-g2] loadState failed, starting fresh", err)
    state = freshState()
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
  state.page = 0
  state.visible = true
  state.lastChecked = null
  retryCount = 0
}

function pageRange(): {start: number; end: number} {
  const start = state.page * pageSize
  return {start, end: Math.min(state.items.length, start + pageSize)}
}

function nextPage(): void {
  const pages = pageCount()
  if (pages <= 1) return
  state.page = (state.page + 1) % pages
  void sync()
}

function prevPage(): void {
  const pages = pageCount()
  if (pages <= 1) return
  state.page = (state.page - 1 + pages) % pages
  void sync()
}

function checkNextOnPage(): void {
  if (!state.visible || state.items.length === 0) return
  const {start, end} = pageRange()
  for (let i = start; i < end; i++) {
    const it = state.items[i] as ChecklistItem
    if (!it.done) {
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
// Field dictation actions (현장 받아쓰기)
// ---------------------------------------------------------------------------

function appendNote(text: string): DictationNote | null {
  const t = text.trim()
  if (!t) return null
  const note: DictationNote = {id: newId("d"), text: t, ts: Date.now()}
  state.notes.push(note)
  if (state.notes.length > MAX_NOTES) state.notes = state.notes.slice(state.notes.length - MAX_NOTES)
  state.notesPage = 0
  return note
}

function notesPlainText(): string {
  return state.notes.map((n) => n.text).join("\n")
}

function nextNotesPage(): boolean {
  const pages = notesPageCount()
  if (pages <= 1 || state.notesPage >= pages - 1) return false
  state.notesPage += 1
  void sync()
  return true
}

function prevNotesPage(): boolean {
  if (state.notesPage <= 0) return false
  state.notesPage -= 1
  void sync()
  return true
}

function deleteLastNote(): boolean {
  const removed = state.notes.pop()
  if (!removed) return false
  clampNotesPage()
  state.lastVoice = `방금 받아쓰기 삭제: ${shortLabel(removed.text)}`
  void sync()
  return true
}

function enterDictate(): void {
  state.mode = "dictate"
  state.visible = true
  state.notesPage = 0
  retryCount = 0
  state.lastVoice = '현장 받아쓰기 시작 — 말하면 받아씁니다 ("기록 끝"으로 복귀)'
}

async function exitDictate(): Promise<void> {
  state.mode = "checklist"
  state.lastVoice = "체크리스트 모드로 복귀"
  await sync()
}

// ---------------------------------------------------------------------------
// Voice commands (glasses microphone → session.transcription)
// ---------------------------------------------------------------------------

let voiceUnsub: (() => void) | null = null

function shortLabel(text: string): string {
  const t = text.trim()
  return t.length > 14 ? `${t.slice(0, 14)}…` : t
}

async function handleDictationUtterance(spoken: string): Promise<void> {
  const cmd = matchDictationCommand(spoken)

  if (cmd === "endDictate") {
    await exitDictate()
    return
  }
  if (cmd === "startDictate") {
    state.lastVoice = "현장 받아쓰기 중 — 말하면 받아씁니다"
    await sync(false)
    return
  }
  if (cmd === "hide") {
    const changed = state.visible
    state.visible = false
    state.lastVoice = "화면 숨김"
    await sync(changed)
    return
  }
  if (cmd === "show") {
    const changed = !state.visible
    state.visible = true
    if (changed) retryCount = 0
    state.lastVoice = "화면 표시"
    await sync(changed)
    return
  }
  if (cmd === "nextPage" || cmd === "prevPage") {
    const pages = notesPageCount()
    const prev = state.notesPage
    if (cmd === "nextPage" && pages > 1 && state.notesPage < pages - 1) state.notesPage += 1
    else if (cmd === "prevPage" && state.notesPage > 0) state.notesPage -= 1
    state.lastVoice =
      state.notesPage !== prev
        ? `${cmd === "nextPage" ? "다음" : "이전"} 페이지 ${state.notesPage + 1}/${pages}`
        : `받아쓰기 ${state.notesPage + 1}/${pages}`
    await sync(state.notesPage !== prev)
    return
  }
  if (cmd === "deleteLast") {
    if (!deleteLastNote()) {
      state.lastVoice = "지울 받아쓰기 없음"
      await sync(false)
    }
    return
  }

  // Plain dictation: normalize digit runs and keep the line on the glasses.
  const text = normalizeDictation(spoken)
  if (!text) return
  const note = appendNote(text)
  if (!note) return
  state.lastVoice = `받아쓰기: ${shortLabel(note.text)}`
  await sync()
}

async function handleTranscription(data: TranscriptionData): Promise<void> {
  await stateReady
  if (!data || data.isFinal === false) return
  if (!state.settings.voiceControl) return
  const spoken = (data.text || "").trim()
  if (!spoken) return

  // Mode switches must work even while the checklist is empty.
  if (state.mode === "dictate") {
    await handleDictationUtterance(spoken)
    return
  }
  if (isDictateStart(spoken)) {
    enterDictate()
    await sync()
    return
  }

  if (state.items.length === 0) return

  const res = parseVoice(spoken, state.items)
  const parts: string[] = []
  let changed = false

  if (res.itemIndexes.length > 0 && res.intent) {
    const want = res.intent === "done"
    const labels: string[] = []
    let toggled = 0
    for (const idx of res.itemIndexes) {
      const it = state.items[idx]
      if (!it) continue
      labels.push(shortLabel(it.text))
      if (it.done !== want) {
        it.done = want
        toggled += 1
        changed = true
      }
      if (want) state.lastChecked = {id: it.id, at: Date.now()}
      else if (state.lastChecked && state.lastChecked.id === it.id) state.lastChecked = null
    }
    if (labels.length > 0) {
      if (toggled === 0 && want) parts.push(`${labels.join(", ")} 이미 ✓`)
      else parts.push(`${labels.join(", ")} ${want ? "✓" : "□"}`)
    }
  }

  if (res.action === "nextPage" || res.action === "prevPage") {
    const pages = pageCount()
    if (pages > 1) {
      const prev = state.page
      if (res.action === "nextPage") state.page = (state.page + 1) % pages
      else state.page = (state.page - 1 + pages) % pages
      if (state.page !== prev) {
        changed = true
        parts.push(`${res.action === "nextPage" ? "다음" : "이전"} 페이지 ${state.page + 1}/${pages}`)
      }
    }
  } else if (res.action === "hide") {
    if (state.visible) {
      state.visible = false
      changed = true
    }
    parts.push("화면 숨김")
  } else if (res.action === "show") {
    if (!state.visible) {
      state.visible = true
      retryCount = 0
      changed = true
    }
    parts.push("화면 표시")
  } else if (res.action === "undoLast") {
    const last = state.lastChecked
    const it = last ? state.items.find((x) => x.id === last.id) : undefined
    if (it && it.done) {
      it.done = false
      state.lastChecked = null
      changed = true
      parts.push(`방금 체크 되돌리기: ${shortLabel(it.text)}`)
    }
  }

  if (parts.length === 0) return
  state.lastVoice = parts.join(" · ").slice(0, 120)
  await sync(changed)
}

/** Subscribe to the glasses mic only while voice control is on. */
function updateVoiceSubscription(s: TypedMiniappSession<Channels>): void {
  const want = state.settings.voiceControl === true
  if (want && !voiceUnsub) {
    try {
      // Korean hint + boosted command words (best effort; a host may refuse).
      void Promise.resolve(
        s.transcription.configure({
          languageHints: ["ko"],
          vocabulary: [
            "완료",
            "취소",
            "해제",
            "되돌리기",
            "체크",
            "받아쓰기",
            "기록 시작",
            "기록 끝",
            "방금 삭제",
            "임신",
            "공태",
            "무발정",
            "피지",
            "수정",
          ],
        }),
      ).catch((err) => {
        console.warn("[pickle-g2] transcription.configure failed", err)
      })
    } catch (err) {
      console.warn("[pickle-g2] transcription.configure failed", err)
    }
    try {
      voiceUnsub = s.transcription.on((data) => {
        void handleTranscription(data).catch((err) => {
          console.warn("[pickle-g2] voice command failed", err)
        })
      })
    } catch (err) {
      console.warn("[pickle-g2] voice subscription failed", err)
      voiceUnsub = null
    }
  } else if (!want && voiceUnsub) {
    try {
      voiceUnsub()
    } catch {
      // already torn down
    }
    voiceUnsub = null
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
    state.page = 0
    state.lastChecked = null
    return sync()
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
    return sync(false)
  })

  s.ui.handle("rerender", async () => {
    await stateReady
    retryCount = 0
    cancelScheduledRetry()
    updateLayout(s)
    return sync()
  })

  // ── Field dictation (현장 받아쓰기) — v1.0.3 ─────────────────────────────
  s.ui.handle("setMode", async ({mode}) => {
    await stateReady
    const next = mode === "dictate" ? "dictate" : "checklist"
    if (state.mode !== next) {
      if (next === "dictate") enterDictate()
      else state.mode = "checklist"
    }
    return sync()
  })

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
    return sync()
  })

  s.ui.handle("setNotesPage", async ({page}) => {
    await stateReady
    const pages = notesPageCount()
    const p = typeof page === "number" && !Number.isNaN(page) ? Math.floor(page) : 0
    state.notesPage = Math.min(Math.max(p, 0), pages - 1)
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
    if (state.mode === "dictate") {
      // Field dictation: swipes page through notes, double tap deletes the
      // last dictated line, long press toggles the display.
      if (kind === "swipe_up") nextNotesPage()
      else if (kind === "swipe_down") prevNotesPage()
      else if (kind === "double_tap") deleteLastNote()
      else if (kind === "long_press") toggleVisible()
      else if (kind === "triple_tap") {
        if (state.notesPage !== 0) {
          state.notesPage = 0
          void sync()
        }
      }
      return
    }
    if (kind === "swipe_up") nextPage()
    else if (kind === "swipe_down") prevPage()
    else if (kind === "single_tap") checkNextOnPage()
    else if (kind === "double_tap") undoLastCheck()
    else if (kind === "long_press") toggleVisible()
    else if (kind === "triple_tap") {
      if (state.page !== 0) {
        state.page = 0
        void sync()
      }
    }
  })

  s.input.onButtonPress((press) => {
    if (press && press.pressType === "long") toggleVisible()
    else if (state.mode === "dictate") nextNotesPage()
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
    void stateReady.then(() => renderGlasses())
  })

  // Capabilities (display width/height/canPosition) often arrive on "ready" or
  // later: whenever they change, re-layout and re-render so the board is not
  // left blank from a render that happened while capabilities.display was null.
  s.on("capabilities", () => {
    updateLayout(s)
    void stateReady.then(() => renderGlasses())
  })

  s.on("visibility", (v) => {
    if (v === "foreground") void stateReady.then(() => renderGlasses())
  })

  stateReady = loadState(s)
  await stateReady
  clampPage()
  clampNotesPage()
  updateVoiceSubscription(s)
  await renderGlasses()
}

/** Test hook: the current state snapshot (same shape the UI receives). */
export function getStateForTest(): AppState {
  return cloneState()
}
