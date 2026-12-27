/**
 * Smoke test — drives the real background logic with the SDK's fake session
 * (no phone, no glasses).  Run: bun run test/smoke.ts
 *
 * Covers:
 *  - session.translation subscriptions: to(target) for auto source,
 *    fromTo(source, target) for a fixed source, stop on pause, re-subscribe
 *    on every settings change (one active subscription at a time);
 *  - interim streaming (liveLine) and final history, 원문\n→ 번역 formatting;
 *  - the single glasses text element ("tr") box/style, 18em word wrapping and
 *    the row limit (7 rows on the 576×288 G2 canvas);
 *  - glasses touch: single_tap = 원문 함께 보기, long_press = 일시정지/재개,
 *    double_tap = 화면·로그 비우기;
 *  - UI RPCs, display diagnostics, persistence across a reload;
 *  - v1.1.0 dual engine: translation-stream passthrough → direct fetch
 *    translation (Google gtx → MyMemory fallback, mocked fetch), the
 *    transcription.on fallback, 450ms interim debounce, same-language raw
 *    passthrough, keepEnglishRaw, dedupe, and the lastSource badge.
 */

import assert from "node:assert/strict"
import {fakeSession} from "@mentra/miniapp/testing"
import type {TranscriptionData, TranslationData} from "@mentra/miniapp/background"
import type {AppState, Channels} from "../src/shared/channels"
import {getStateForTest, scrollTickForTest, startMiniapp, stopTimersForTest} from "../src/background/app"

type El = {id?: string; type?: string; text: string; box?: Record<string, number>; style?: Record<string, unknown>}
type Fake = ReturnType<typeof fakeSession<Channels>>

const G2_CAPS = {
  display: {width: 576, height: 288, canPosition: true, maxTextElements: 4},
}

const STORAGE_KEY = "pickleTranslate.state.v1"

function renderCalls(fake: Fake) {
  return fake.calls.filter((c) => c.api === "display.render").map((c) => c.args as unknown[])
}

function lastFrame(fake: Fake): El[] {
  const calls = renderCalls(fake)
  return calls[calls.length - 1][0] as El[]
}

/** The single glasses text element ("tr") and its rows. */
function board(fake: Fake) {
  const frame = lastFrame(fake)
  assert.equal(frame.length, 1, "board is a single element")
  const el = frame[0] as El
  assert.equal(el.type, "text")
  assert.equal(el.id, "tr")
  assert.deepEqual(el.box, {x: 2, y: 0, w: 572, h: 288}, "v1.3.0: board box fills the full canvas height (2px side margins)")
  assert.equal(el.style?.textWindow, "start", "v1.2.0: rows are our own window top-down")
  assert.equal(el.style?.breakMode, "word")
  const lines = el.text.split("\n")
  assert.equal(el.style?.maxLines, lines.length, "maxLines matches the rows drawn (never clipped)")
  return {el, lines}
}

/** v1.2.0 — G2 width units: Korean/CJK = 2, ASCII = 1. */
function em(text: string): number {
  let n = 0
  for (const ch of text) n += ch.charCodeAt(0) < 0x80 ? 1 : 2
  return n
}
const LINE_MAX_UNITS = 54

/** Let the background's async event chain (render → persist → push) finish. */
async function tick(fake: Fake, ms = 15): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
  await fake.settled(10)
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function stateOf(fake: Fake): Promise<AppState> {
  return (await fake.request("getState", {})) as AppState
}

/** Simulate the host announcing glasses capabilities (fakeSession has no setter). */
function setCapabilities(fake: Fake, caps: typeof G2_CAPS | null): void {
  Object.defineProperty(fake.session, "capabilities", {value: caps, configurable: true, writable: true})
  fake.emitEvent("capabilities", caps)
}

function tr(text: string, extra: Partial<TranslationData> = {}): TranslationData {
  return {
    text,
    isFinal: true,
    sourceLanguage: "en-US",
    targetLanguage: "ko-KR",
    ...extra,
  }
}

async function main() {
  // ── Global fetch mock for the direct translation engine (v1.1.0) ───────
  const realFetch = globalThis.fetch
  const fetchLog: string[] = []
  let googleMode: "ok" | "reject" | "empty" = "ok"
  let myMemoryMode: "ok" | "reject" = "ok"
  const EN_KO_DICT: Record<string, string> = {
    "Good morning, how are you?": "좋은 아침이에요, 잘 지내세요?",
    "Where is the bathroom?": "화장실이 어디예요?",
    "I would like a coffee": "커피 한 잔 주세요",
    "One two three": "하나 둘 셋",
    "I need a taxi": "택시가 필요해요",
  }
  const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}})
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    fetchLog.push(url)
    const u = new URL(url)
    const q = u.searchParams.get("q") ?? ""
    if (u.hostname === "translate.googleapis.com") {
      if (googleMode === "reject") throw new Error("google network down")
      if (googleMode === "empty") return jsonResponse([[["", q, null, null, 1]], null, "en"])
      const t = EN_KO_DICT[q] ?? `[${u.searchParams.get("tl") || ""}] ${q}`
      return jsonResponse([[[t, q, null, null, 1]], null, "en"])
    }
    if (u.hostname === "api.mymemory.translated.net") {
      if (myMemoryMode === "reject") throw new Error("mymemory down")
      const tl = (u.searchParams.get("langpair") || "").split("|")[1] || "ko"
      const t = EN_KO_DICT[q] ?? `[mm:${tl}] ${q}`
      return jsonResponse({responseData: {translatedText: t}})
    }
    throw new Error(`unexpected fetch: ${url}`)
  }) as typeof fetch

  const fake = fakeSession<Channels>()
  fake.connect(true, "Even Realities G2")

  // ── Spy on session.translation: record the pair asked for and count the
  //    subscriptions that are actually alive (unsubscribed = removed).
  const trModule = fake.session.translation
  const toFn = trModule.to
  const fromToFn = trModule.fromTo
  const toCalls: unknown[] = []
  const fromToCalls: Array<[unknown, unknown]> = []
  let activeTo = 0
  let activeFromTo = 0
  ;(trModule as unknown as {to: typeof trModule.to}).to = (target, handler) => {
    toCalls.push(target)
    const un = toFn(target, handler)
    activeTo += 1
    return () => {
      activeTo -= 1
      un()
    }
  }
  ;(trModule as unknown as {fromTo: typeof trModule.fromTo}).fromTo = (source, target, handler) => {
    fromToCalls.push([source, target])
    const un = fromToFn(source, target, handler)
    activeFromTo += 1
    return () => {
      activeFromTo -= 1
      un()
    }
  }
  const active = () => activeTo + activeFromTo
  const emitTo = async (data: TranslationData) => {
    fake.emit(toFn, data)
    await tick(fake)
  }
  const emitFromTo = async (data: TranslationData) => {
    fake.emit(fromToFn, data)
    await tick(fake)
  }

  await startMiniapp(fake.session)
  await tick(fake)

  // ── A) Startup ───────────────────────────────────────────────────────────
  assert.equal(renderCalls(fake).length, 2, "v1.3.0: startup = capacity probe frame + final frame")
  assert.equal(
    (renderCalls(fake)[0][1] as {includeTextLayout?: boolean} | undefined)?.includeTextLayout,
    true,
    "v1.3.0: the first frame asks the host for its text capacity (includeTextLayout)",
  )
  assert.equal(
    ((renderCalls(fake)[0][0] as El[])[0]?.style?.maxLines),
    16,
    "probe frame uses the unbounded probe line limit",
  )
  assert.deepEqual(board(fake).lines, ["🎧 듣는 중… 자동 → 한국어"], "idle placeholder on the glasses")

  let st = await stateOf(fake)
  assert.deepEqual(
    st.settings,
    {
      sourceLang: "auto",
      targetLang: "ko",
      showOriginal: true,
      paused: false,
      keepEnglishRaw: false,
      autoScroll: true,
      scrollSpeed: "normal",
      screenRows: "auto",
    },
    "defaults (v1.3.0: auto-scroll on · 7 rows by default)",
  )
  // The middle sections drive scroll steps explicitly; real timers stay off.
  st = (await fake.request("setSettings", {settings: {...st.settings, autoScroll: false}})) as AppState
  assert.equal(st.settings.autoScroll, false, "auto-scroll can be turned off")
  assert.equal(st.lastSource, "", "no receive source before the first line")
  assert.equal(st.history.length, 0)
  assert.equal(st.liveLine, "")
  assert.equal(st.liveOriginal, "")
  assert.equal(st.subscription, "● 번역 중 · 자동 → 한국어")
  assert.ok(st.displayDebug, "displayDebug is always present")
  assert.match(st.displayDebug || "", /화면 정보 없음/, "no display capabilities yet → assumed size")
  assert.equal(st.displayDiag?.ready, false)

  // auto source → translation.to(target) only, with the canonical BCP-47 tag.
  assert.deepEqual(toCalls, ["ko-KR"], "auto source subscribes with translation.to('ko-KR')")
  assert.equal(fromToCalls.length, 0, "fromTo is not used while the source is auto")
  assert.equal(activeTo, 1)
  assert.equal(active(), 1, "exactly one live subscription")

  // Capabilities arrive late → the app re-renders on its own (v1.3.0: it also
  // re-probes the host text capacity → probe frame + final frame).
  let rendersBefore = renderCalls(fake).length
  setCapabilities(fake, G2_CAPS)
  await tick(fake)
  assert.equal(renderCalls(fake).length, rendersBefore + 2, "capabilities event triggers a capacity probe + final re-render")
  st = await stateOf(fake)
  assert.equal(st.displayDiag?.ready, true)
  assert.equal(st.displayDiag?.width, 576)
  assert.equal(st.displayDiag?.height, 288)
  assert.equal(st.displayDebug, "안경: 576×288 · displayed")

  // "ready" event also re-renders.
  rendersBefore = renderCalls(fake).length
  fake.emitEvent("ready", undefined)
  await tick(fake)
  assert.equal(renderCalls(fake).length, rendersBefore + 1, "ready event re-renders")

  // ── B) Interim streaming → final history (auto → ko) ─────────────────────
  await emitTo(tr("안녕하세요, 어디 가세요?", {isFinal: false, originalText: "Hello, where are you going?"}))
  st = await stateOf(fake)
  assert.equal(st.history.length, 0, "an interim line is not history yet")
  assert.equal(st.liveLine, "안녕하세요, 어디 가세요?", "interim translation streams into liveLine")
  assert.equal(st.liveOriginal, "Hello, where are you going?", "interim original streams into liveOriginal")
  let lines = board(fake).lines
  assert.deepEqual(lines, ["Hello, where are you going?", "→ 안녕하세요, 어디 가세요?"], "원문\\n→ 번역 on the glasses")
  assert.ok(lines.every((l) => em(l) <= LINE_MAX_UNITS + 1e-9), "every row fits the 54-unit glasses row")
  assert.equal((await stateOf(fake)).displayDebug, "안경: 576×288 · displayed")

  // Final of the same utterance → history, live cleared.
  await emitTo(tr("안녕하세요, 어디 가세요?", {originalText: "Hello, where are you going?"}))
  st = await stateOf(fake)
  assert.equal(st.history.length, 1, "final result is appended to history")
  assert.equal(st.liveLine, "", "liveLine cleared after the final")
  assert.equal(st.liveOriginal, "", "liveOriginal cleared after the final")
  assert.equal(st.history[0]?.original, "Hello, where are you going?")
  assert.equal(st.history[0]?.translated, "안녕하세요, 어디 가세요?")
  assert.equal(st.history[0]?.sourceLanguage, "en-US")
  assert.equal(st.history[0]?.targetLanguage, "ko-KR")
  assert.ok((st.history[0]?.ts || 0) > 0, "history line carries a timestamp")
  lines = board(fake).lines
  assert.deepEqual(lines, ["Hello, where are you going?", "→ 안녕하세요, 어디 가세요?"])
  const saved = JSON.parse(fake.storage.get(STORAGE_KEY) as string) as AppState
  assert.equal(saved.history.length, 1, "history is persisted in session.storage")

  // Next utterance streams under the first one.
  await emitTo(tr("지하철역은 어디예요?", {isFinal: false, originalText: "Where is the subway station?"}))
  lines = board(fake).lines
  assert.equal(lines.length, 4, "previous final + live interim")
  assert.equal(lines[2], "Where is the subway station?")
  assert.equal(lines[3], "→ 지하철역은 어디예요?", "live line is always the bottom row")
  await emitTo(tr("지하철역은 어디예요?", {originalText: "Where is the subway station?"}))
  st = await stateOf(fake)
  assert.equal(st.history.length, 2)
  assert.equal(st.liveLine, "")

  // A final with no originalText shows just the translation (no arrow).
  await emitTo(tr("감사합니다", {originalText: undefined}))
  st = await stateOf(fake)
  assert.equal(st.history.length, 3)
  assert.equal(st.history[2]?.original, "")
  lines = board(fake).lines
  assert.equal(lines[lines.length - 1], "감사합니다", "no original → no arrow prefix")

  // Empty events are ignored.
  await emitTo(tr("   "))
  st = await stateOf(fake)
  assert.equal(st.history.length, 3, "empty final ignored")

  // ── C) Glasses touch gestures ────────────────────────────────────────────
  // single_tap → showOriginal off → translations only.
  fake.emit(fake.session.input.onTouch, {kind: "single_tap"})
  await tick(fake)
  st = await stateOf(fake)
  assert.equal(st.settings.showOriginal, false, "single tap toggles 원문 함께 보기")
  lines = board(fake).lines
  assert.deepEqual(lines, ["안녕하세요, 어디 가세요?", "지하철역은 어디예요?", "감사합니다"], "original rows hidden")
  assert.equal(lines.some((l) => l.startsWith("→")), false)
  assert.equal(JSON.parse(fake.storage.get(STORAGE_KEY) as string).settings.showOriginal, false, "showOriginal persisted")

  fake.emit(fake.session.input.onTouch, {kind: "single_tap"})
  await tick(fake)
  st = await stateOf(fake)
  assert.equal(st.settings.showOriginal, true)
  assert.equal(board(fake).lines.length, 5, "v1.3.0: originals back — 5 rows fit one 7-row screen (no scroll)")
  assert.equal(board(fake).lines[0], "Hello, where are you going?", "no progress indicator while everything fits")
  assert.equal((await stateOf(fake)).scroll?.overflow, false, "5 rows ≤ 7 → no overflow")

  // long_press → pause: subscription torn down, pause row shown, events ignored.
  fake.emit(fake.session.input.onTouch, {kind: "long_press"})
  await tick(fake)
  st = await stateOf(fake)
  assert.equal(st.settings.paused, true, "long press pauses")
  assert.equal(active(), 0, "paused → translation subscription stopped")
  assert.equal(st.subscription, "⏸ 일시정지 · 자동 → 한국어")
  lines = board(fake).lines
  assert.equal(lines[lines.length - 1], "⏸ 일시정지 · 길게 눌러 재개", "pause row at the bottom")
  await emitTo(tr("일시정지 중에 들린 말"))
  st = await stateOf(fake)
  assert.equal(st.history.length, 3, "paused → incoming events ignored")

  // long_press again → resume: resubscribed and listening again.
  fake.emit(fake.session.input.onTouch, {kind: "long_press"})
  await tick(fake)
  st = await stateOf(fake)
  assert.equal(st.settings.paused, false)
  assert.equal(activeTo, 1, "resumed → translation.to subscribed again")
  assert.equal(toCalls.length, 2, "re-subscribed with the same pair")
  await emitTo(tr("다시 듣습니다", {originalText: "Listening again"}))
  st = await stateOf(fake)
  assert.equal(st.history.length, 4, "events flow again after resume")
  assert.equal(board(fake).lines[board(fake).lines.length - 1], "→ 다시 듣습니다")

  // double_tap → clear history and live line; the glasses go back to idle.
  fake.emit(fake.session.input.onTouch, {kind: "double_tap"})
  await tick(fake)
  st = await stateOf(fake)
  assert.equal(st.history.length, 0, "double tap clears the history")
  assert.equal(st.liveLine, "")
  assert.equal(st.liveOriginal, "")
  assert.deepEqual(board(fake).lines, ["🎧 듣는 중… 자동 → 한국어"], "empty history → idle placeholder")
  assert.equal(JSON.parse(fake.storage.get(STORAGE_KEY) as string).history.length, 0, "cleared history persisted")

  // ── D) Language chips (setSettings) → re-subscribe ───────────────────────
  st = (await fake.request("setSettings", {
    settings: {sourceLang: "en", targetLang: "ja", showOriginal: true, paused: false, keepEnglishRaw: false, autoScroll: false, scrollSpeed: "normal"},
  })) as AppState
  await tick(fake)
  assert.equal(st.subscription, "● 번역 중 · 영어 → 일본어")
  assert.equal(activeTo, 0, "old auto subscription stopped")
  assert.equal(activeFromTo, 1, "fixed source → fromTo subscription")
  assert.deepEqual(fromToCalls[fromToCalls.length - 1], ["en-US", "ja-JP"], "fromTo('en-US', 'ja-JP')")

  // Events from the fromTo stream are handled; the stale `to` stream is not.
  await emitFromTo(tr("こんにちは", {isFinal: false, originalText: "Hello", sourceLanguage: "en-US", targetLanguage: "ja-JP"}))
  st = await stateOf(fake)
  assert.equal(st.liveLine, "こんにちは")
  assert.deepEqual(board(fake).lines, ["Hello", "→ こんにちは"])
  await emitTo(tr("stale stream line"))
  st = await stateOf(fake)
  assert.equal(st.history.length, 0, "unsubscribed to-stream handlers are gone")
  await emitFromTo(tr("こんにちは", {originalText: "Hello", sourceLanguage: "en-US", targetLanguage: "ja-JP"}))
  st = await stateOf(fake)
  assert.equal(st.history.length, 1)
  assert.equal(st.history[0]?.translated, "こんにちは")

  // Back to auto, target Chinese → to("zh-CN").
  st = (await fake.request("setSettings", {
    settings: {sourceLang: "auto", targetLang: "zh", showOriginal: true, paused: false, keepEnglishRaw: false, autoScroll: false, scrollSpeed: "normal"},
  })) as AppState
  await tick(fake)
  assert.equal(activeTo, 1, "auto source → to() again")
  assert.equal(activeFromTo, 0, "fromTo subscription stopped")
  assert.equal(toCalls[toCalls.length - 1], "zh-CN")

  // Paused through settings → no subscription; unpaused → subscribed again.
  st = (await fake.request("setSettings", {
    settings: {sourceLang: "auto", targetLang: "zh", showOriginal: true, paused: true, keepEnglishRaw: false, autoScroll: false, scrollSpeed: "normal"},
  })) as AppState
  await tick(fake)
  assert.equal(active(), 0, "paused from the UI → unsubscribed")
  assert.equal(board(fake).lines[board(fake).lines.length - 1], "⏸ 일시정지 · 길게 눌러 재개")
  st = (await fake.request("setSettings", {
    settings: {sourceLang: "auto", targetLang: "zh", showOriginal: true, paused: false, keepEnglishRaw: false, autoScroll: false, scrollSpeed: "normal"},
  })) as AppState
  await tick(fake)
  assert.equal(activeTo, 1, "unpaused from the UI → subscribed again")
  assert.equal(toCalls[toCalls.length - 1], "zh-CN", "still Chinese")

  // Unknown language codes fall back to the defaults and re-subscribe to ko.
  st = (await fake.request("setSettings", {
    settings: {sourceLang: "fr" as never, targetLang: "de" as never, showOriginal: true, paused: false, keepEnglishRaw: false, autoScroll: false, scrollSpeed: "normal"},
  })) as AppState
  await tick(fake)
  assert.equal(st.settings.sourceLang, "auto", "unknown source language → auto")
  assert.equal(st.settings.targetLang, "ko", "unknown target language → ko")
  assert.equal(toCalls[toCalls.length - 1], "ko-KR", "re-subscribed to the Korean target")
  assert.equal(active(), 1, "still exactly one live subscription")

  // ── E) Wrapping + row budget + v1.2.0 auto-scroll ────────────────────────
  st = (await fake.request("clearHistory", {})) as AppState
  await tick(fake)
  assert.equal(st.history.length, 0)
  const longOrig =
    "The quick brown fox jumps over the lazy dog near the river bank every single morning before breakfast"
  const longTr =
    "빠른 갈색 여우가 아침 식사 전에 매일 아침 강둑 근처에서 게으른 개를 뛰어넘습니다 그리고 다시 집으로 돌아옵니다 그리고 저녁에는 가족과 함께 공원 산책을 하며 하루를 마무리합니다 다음 날도 같은 시간에 다시 만나기로 약속했습니다 그리고 따뜻한 커피 한 잔을 마시며 하루를 시작합니다"
  await emitTo(tr(longTr, {originalText: longOrig}))
  lines = board(fake).lines
  assert.equal(lines.length, 7, "v1.3.0: one screen = [w/n] + 6 content rows")
  assert.match(lines[0] || "", /^\[\d+\/\d+\]$/, "progress indicator on the first row")
  const scrollRows = lines.slice(1)
  assert.ok(scrollRows.every((l) => em(l) <= LINE_MAX_UNITS + 1e-9), "v1.2.0: wrapped rows fill up to 54 units (Korean 27자) and never exceed it")
  st = await stateOf(fake)
  assert.ok((st.scroll?.rows || 0) > 6, "a long sentence wraps across more rows than one screen")
  assert.ok(st.scroll?.overflow, "overflow → auto-scroll windows")
  assert.equal(st.scroll?.window, (st.scroll?.row || 0) + 1, "window number follows the row")
  assert.equal(st.scroll?.visible.length, 6, "6 content rows visible")
  assert.equal(lines[1], st.scroll?.visible[0], "first window starts at the sentence's first row")

  // Auto-scroll off: the window stays at the first row of the sentence.
  const windows = st.scroll?.windows || 0
  const firstWindow = board(fake).lines.join("\n")
  await scrollTickForTest()
  await tick(fake)
  assert.equal(board(fake).lines.join("\n"), firstWindow, "auto-scroll off → timer step does nothing")

  // Turn auto-scroll on → each tick slides the window down one row.
  st = (await fake.request("setSettings", {settings: {...st.settings, autoScroll: true, scrollSpeed: "fast"}})) as AppState
  assert.equal(st.settings.scrollSpeed, "fast")
  assert.equal(st.scroll?.window, 1, "new content starts on its first row")
  await scrollTickForTest()
  await tick(fake)
  st = await stateOf(fake)
  assert.equal(st.scroll?.row, 1, "tick → one row down")
  assert.equal(board(fake).lines[0], `[2/${windows}]`, "progress indicator follows the window")
  assert.deepEqual(
    board(fake).lines.slice(1),
    st.scroll?.visible,
    "visible rows = the window the phone preview shows",
  )

  // Walk to the last window (we are on window 2) → one extra tick holds, the next loops to the top.
  for (let i = 0; i < windows - 2; i++) await scrollTickForTest()
  st = await stateOf(fake)
  assert.equal(st.scroll?.window, windows, "reached the last window")
  await scrollTickForTest()
  st = await stateOf(fake)
  assert.equal(st.scroll?.window, windows, "holds on the last window for one interval")
  await scrollTickForTest()
  st = await stateOf(fake)
  assert.equal(st.scroll?.window, 1, "then loops back to the first window")
  assert.equal(board(fake).lines[0], `[1/${windows}]`)

  // Sorted order: every row of the sentence is eventually shown (nothing clipped).
  const seen = new Set<string>()
  for (let i = 0; i < windows; i++) {
    for (const l of (await stateOf(fake)).scroll?.visible || []) seen.add(l)
    await scrollTickForTest()
  }
  const allRows = seen.size
  assert.equal(allRows, st.scroll?.rows, "every wrapped row is shown across the windows")
  assert.ok([...seen].some((l) => l.startsWith("→")), "translation rows carry the arrow")
  assert.ok([...seen].some((l) => l.endsWith("시작합니다")), "the end of the long translation is shown too")
  await scrollTickForTest()
  st = await stateOf(fake)
  assert.equal(st.scroll?.window, 1, "back at the top after the full walk")

  // Manual step RPC (phone buttons): next / previous wrap around.
  st = (await fake.request("scrollStep", {delta: 1})) as AppState
  assert.equal(st.scroll?.window, 2, "scrollStep +1")
  st = (await fake.request("scrollStep", {delta: -1})) as AppState
  assert.equal(st.scroll?.window, 1, "scrollStep -1")
  st = (await fake.request("scrollStep", {delta: -1})) as AppState
  assert.equal(st.scroll?.window, windows, "scrollStep -1 at the top wraps to the end")

  // Four more finals → only the latest sentence blocks stay; the newest starts on its last window.
  for (let i = 1; i <= 4; i++) {
    await emitTo(tr(`새 문장 ${i}입니다`, {originalText: `New sentence number ${i}`}))
  }
  lines = board(fake).lines
  assert.equal(lines.length, 7, "v1.3.0: 4 short blocks (8 rows) → [w/n] + 6-row window")
  assert.match(lines[0] || "", /^\[3\/3\]$/, "snapped to the newest block (last window: 8 rows / 6-row window = 3)")
  assert.equal(lines[lines.length - 1], "→ 새 문장 4입니다", "newest translation is the bottom row")
  assert.equal(lines[lines.length - 2], "New sentence number 4", "its original sits right above")
  assert.equal(lines.some((l) => l.includes("fox")), false, "old sentences scroll off the glasses")
  st = await stateOf(fake)
  assert.equal(st.history.length, 5, "history keeps all 5 lines")

  // Real timer: fast = 1.5s per row (the same path the glasses use).
  st = (await fake.request("scrollStep", {delta: -1})) as AppState
  assert.equal(st.scroll?.window, 2, "manual step back to window 2")
  st = (await fake.request("setSettings", {settings: {...st.settings, autoScroll: true, scrollSpeed: "fast"}})) as AppState
  assert.equal(st.scroll?.window, 2, "toggling auto-scroll keeps the reading position")
  await sleep(1650)
  await tick(fake)
  st = await stateOf(fake)
  assert.equal(st.scroll?.window, 3, "1.5s later the timer slid one row")

  // Leave auto-scroll off + timers stopped for the remaining sections.
  st = (await fake.request("setSettings", {settings: {...st.settings, autoScroll: false, scrollSpeed: "normal"}})) as AppState
  stopTimersForTest()

  // ── F) Display diagnostics + UI RPCs ─────────────────────────────────────
  rendersBefore = renderCalls(fake).length
  fake.answer(fake.session.display.render, async () => ({status: "blocked", reason: "owned-by-other"}))
  st = (await fake.request("rerender", {})) as AppState
  assert.equal(renderCalls(fake).length, rendersBefore + 1, "rerender forces a render call")
  assert.equal(st.displayDiag?.status, "blocked")
  assert.equal(st.displayDiag?.reason, "owned-by-other")
  assert.equal(st.displayDebug, "안경: 576×288 · blocked: owned-by-other")

  fake.answer(fake.session.display.render, async () => ({status: "displayed", degraded: true, dropped: ["tr"]}))
  st = (await fake.request("rerender", {})) as AppState
  assert.equal(st.displayDiag?.degraded, true)
  assert.deepEqual(st.displayDiag?.dropped, ["tr"])
  assert.equal(st.displayDebug, "안경: 576×288 · displayed · degraded · dropped(tr)")

  fake.answer(fake.session.display.render, async () => ({status: "displayed"}))
  st = (await fake.request("rerender", {})) as AppState
  assert.equal(st.displayDebug, "안경: 576×288 · displayed")

  // UI receives the same state on the "state" channel.
  fake.open()
  await tick(fake)
  const pushed = fake.last("state") as AppState | undefined
  assert.ok(pushed, "state pushed to UI on open")
  assert.equal(pushed?.displayDebug, "안경: 576×288 · displayed")
  assert.equal(pushed?.history.length, 5)

  // toggleShowOriginal / togglePause / clearHistory RPCs drive the same actions.
  st = (await fake.request("toggleShowOriginal", {})) as AppState
  assert.equal(st.settings.showOriginal, false)
  st = (await fake.request("toggleShowOriginal", {})) as AppState
  assert.equal(st.settings.showOriginal, true)
  st = (await fake.request("togglePause", {})) as AppState
  assert.equal(st.settings.paused, true)
  assert.equal(active(), 0, "togglePause RPC stops the subscription")
  st = (await fake.request("togglePause", {})) as AppState
  assert.equal(st.settings.paused, false)
  assert.equal(active(), 1)

  // getState and the test hook agree.
  st = await stateOf(fake)
  assert.deepEqual(st.history.map((h) => h.id), getStateForTest().history.map((h) => h.id))

  // ── G) Persistence → reload ──────────────────────────────────────────────
  const snapshot = JSON.parse(fake.storage.get(STORAGE_KEY) as string) as {
    settings: AppState["settings"]
    history: AppState["history"]
  }
  assert.equal(snapshot.history.length, 5, "history saved")
  assert.equal(snapshot.settings.targetLang, "ko")
  assert.equal(snapshot.settings.showOriginal, true)

  const store: Record<string, string> = {}
  for (const [k, v] of fake.storage) store[k] = v
  const fake2 = fakeSession<Channels>({storage: store})
  fake2.connect(true, "Even Realities G2")
  await startMiniapp(fake2.session)
  await tick(fake2)
  const st2 = await stateOf(fake2)
  assert.equal(st2.history.length, 5, "history restored after reload")
  assert.equal(st2.history[4]?.translated, "새 문장 4입니다")
  assert.deepEqual(st2.settings, snapshot.settings, "settings restored after reload")
  assert.equal(st2.liveLine, "", "live line is never restored")
  assert.equal(board(fake2).lines[board(fake2).lines.length - 1], "→ 새 문장 4입니다", "reload redraws the newest lines")

  // clearHistory empties storage too (driven on the reloaded session — the
  // background module is a singleton, so `session` now points at fake2).
  st = (await fake2.request("clearHistory", {})) as AppState
  await tick(fake2)
  assert.equal(st.history.length, 0)
  assert.equal(JSON.parse(fake2.storage.get(STORAGE_KEY) as string).history.length, 0)
  assert.deepEqual(board(fake2).lines, ["🎧 듣는 중… 자동 → 한국어"], "cleared → idle placeholder again")

  // ── H) v1.1.0 dual engine: transcription + direct fetch translation ──────
  const store2: Record<string, string> = {}
  for (const [k, v] of fake2.storage) store2[k] = v
  const fake3 = fakeSession<Channels>({storage: store2})
  fake3.connect(true, "Even Realities G2")
  // translation.to is an on…-style listener in the fake (not in `calls`): spy to capture its handler.
  const tr3To = fake3.session.translation.to
  const tr3ToHandlers: Array<(d: TranslationData) => void> = []
  ;(fake3.session.translation as unknown as {to: typeof tr3To}).to = (target, handler) => {
    tr3ToHandlers.push(handler)
    return tr3To(target, handler)
  }
  await startMiniapp(fake3.session)
  await tick(fake3)
  setCapabilities(fake3, G2_CAPS)
  await tick(fake3)
  await fake3.request("setSettings", {
    settings: {sourceLang: "auto", targetLang: "ko", showOriginal: true, paused: false, keepEnglishRaw: false, autoScroll: false, scrollSpeed: "normal"},
  })
  await fake3.request("clearHistory", {})
  await tick(fake3)
  fetchLog.length = 0

  assert.equal(tr3ToHandlers.length, 1, "translation.to is subscribed on the new session")
  const onTr3 = tr3ToHandlers[0]
  const emitTx = (data: TranscriptionData) => fake3.emit(fake3.session.transcription.on, data)

  // H1) The reported bug: the translation stream passes the English original
  //     through untranslated (text === originalText) → direct fetch translation.
  googleMode = "ok"
  onTr3({
    text: "Good morning, how are you?",
    originalText: "Good morning, how are you?",
    isFinal: true,
    sourceLanguage: "en-US",
    targetLanguage: "ko-KR",
    utteranceId: "u1",
  })
  await sleep(60)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 1, "passthrough stream line → direct translation stored")
  assert.equal(st.history[0]?.original, "Good morning, how are you?")
  assert.equal(st.history[0]?.translated, "좋은 아침이에요, 잘 지내세요?")
  assert.equal(st.lastSource, "direct", "badge → 음성인식+직접번역")
  assert.equal(fetchLog.length, 1, "one direct fetch")
  assert.match(
    fetchLog[0] || "",
    /^https:\/\/translate\.googleapis\.com\/translate_a\/single\?client=gtx&sl=auto&tl=ko&dt=t&q=Good%20morning/,
  )
  lines = board(fake3).lines
  assert.deepEqual(
    lines,
    ["Good morning, how are you?", "→ 좋은 아침이에요, 잘 지내세요?"],
    "direct translation on the glasses",
  )

  // H2) The same sentence from transcription (both streams carry it) → deduped.
  emitTx({text: "Good morning, how are you?", isFinal: true, source: "cloud", language: "en-US"})
  await sleep(40)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 1, "same sentence from transcription is deduped")
  assert.equal(fetchLog.length, 1, "no second fetch for the duplicate")

  // H3) Stream silent → the transcription sentence is translated directly.
  emitTx({text: "Where is the bathroom?", isFinal: true, source: "cloud", language: "en-US"})
  await sleep(60)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 2)
  assert.equal(st.history[1]?.original, "Where is the bathroom?")
  assert.equal(st.history[1]?.translated, "화장실이 어디예요?", "transcription sentence translated directly")
  assert.equal(st.history[1]?.sourceLanguage, "en-US")
  assert.equal(st.lastSource, "direct")
  assert.equal(fetchLog.length, 2)

  // H4) Both streams for one utterance (stream interim + transcription final) → one line.
  onTr3({
    text: "I would like a coffee",
    originalText: "I would like a coffee",
    isFinal: false,
    sourceLanguage: "en-US",
    targetLanguage: "ko-KR",
    utteranceId: "u4",
  })
  await sleep(20)
  emitTx({text: "I would like a coffee", isFinal: true, source: "cloud", language: "en-US"})
  await sleep(600)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 3, "same utterance from both streams stored once")
  assert.equal(st.history[2]?.translated, "커피 한 잔 주세요")
  assert.equal(st.liveLine, "", "interim cleared by the final")
  assert.equal(fetchLog.length, 3, "one fetch for the utterance")

  // H5) Interim → 450ms debounce → live subtitle; final reuses the cache.
  emitTx({text: "One two three", isFinal: false, source: "cloud", language: "en-US"})
  await sleep(250)
  st = await stateOf(fake3)
  assert.equal(st.liveLine, "", "interim translation waits for the 450ms debounce")
  assert.equal(fetchLog.length, 3, "no fetch before the debounce")
  await sleep(300)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.liveLine, "하나 둘 셋", "debounced interim → liveLine")
  assert.equal(st.liveOriginal, "One two three")
  assert.equal(st.history.length, 3, "interim is not history")
  assert.equal(st.lastSource, "direct")
  assert.equal(fetchLog.length, 4)
  lines = board(fake3).lines
  assert.deepEqual(lines.slice(-2), ["One two three", "→ 하나 둘 셋"], "live subtitle at the bottom of the glasses")

  emitTx({text: "One two three", isFinal: true, source: "cloud", language: "en-US"})
  await sleep(40)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 4, "final appended")
  assert.equal(st.history[3]?.translated, "하나 둘 셋")
  assert.equal(st.liveLine, "", "live line cleared")
  assert.equal(fetchLog.length, 4, "cached direct translation reused for the final")

  // H6) A real stream translation takes priority and upgrades the direct line.
  emitTx({text: "Thank you very much", isFinal: true, source: "cloud", language: "en-US"})
  await sleep(60)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 5)
  assert.equal(st.history[4]?.translated, "[ko] Thank you very much")
  assert.equal(st.lastSource, "direct")

  onTr3({
    text: "정말 감사합니다",
    originalText: "Thank you very much",
    isFinal: true,
    sourceLanguage: "en-US",
    targetLanguage: "ko-KR",
    utteranceId: "u6",
  })
  await sleep(60)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 5, "genuine stream translation upgrades the direct line in place")
  assert.equal(st.history[4]?.translated, "정말 감사합니다", "genuine translation takes priority")
  assert.equal(st.lastSource, "translation", "badge → 번역 스트림")
  assert.ok(board(fake3).lines.includes("→ 정말 감사합니다"))

  // H7) While the stream is healthy, transcription is skipped (no duplicates).
  const fetchesBeforeHealthy = fetchLog.length
  emitTx({text: "Hello there", isFinal: true, source: "cloud", language: "en-US"})
  await sleep(40)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 5, "transcription skipped while the translation stream is healthy")
  assert.equal(fetchLog.length, fetchesBeforeHealthy)

  // H8) A sentence already in the target language → shown raw, no translation call.
  onTr3({
    text: "안녕하세요 반갑습니다",
    originalText: "안녕하세요 반갑습니다",
    isFinal: true,
    sourceLanguage: "ko-KR",
    targetLanguage: "ko-KR",
    utteranceId: "u8",
  })
  await sleep(40)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 6)
  assert.equal(st.history[5]?.original, "", "same-language line has no duplicate original row")
  assert.equal(st.history[5]?.translated, "안녕하세요 반갑습니다")
  assert.equal(fetchLog.length, fetchesBeforeHealthy, "no translation call for the target language")
  assert.equal(board(fake3).lines[board(fake3).lines.length - 1], "안녕하세요 반갑습니다")

  // H9) keepEnglishRaw ON → English shown raw, no translation call.
  await fake3.request("setSettings", {
    settings: {sourceLang: "auto", targetLang: "ko", showOriginal: true, paused: false, keepEnglishRaw: true, autoScroll: false, scrollSpeed: "normal"},
  })
  await tick(fake3)
  assert.equal((await stateOf(fake3)).settings.keepEnglishRaw, true, "keepEnglishRaw toggled on")
  const fetchesBeforeRaw = fetchLog.length
  emitTx({text: "Good night", isFinal: true, source: "cloud", language: "en-US"})
  await sleep(40)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 7)
  assert.equal(st.history[6]?.original, "")
  assert.equal(st.history[6]?.translated, "Good night", "keepEnglishRaw → English shown raw")
  assert.equal(fetchLog.length, fetchesBeforeRaw, "no translation call with keepEnglishRaw on")

  // H10) keepEnglishRaw OFF; Google gives an empty result → MyMemory fallback.
  await fake3.request("setSettings", {
    settings: {sourceLang: "auto", targetLang: "ko", showOriginal: true, paused: false, keepEnglishRaw: false, autoScroll: false, scrollSpeed: "normal"},
  })
  await tick(fake3)
  googleMode = "empty"
  const fetchesBeforeFallback = fetchLog.length
  emitTx({text: "I need a taxi", isFinal: true, source: "cloud", language: "en-US"})
  await sleep(80)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 8)
  assert.equal(st.history[7]?.translated, "택시가 필요해요", "MyMemory fallback translation")
  assert.equal(fetchLog.length, fetchesBeforeFallback + 2, "google then MyMemory")
  assert.match(
    fetchLog[fetchLog.length - 1] || "",
    /^https:\/\/api\.mymemory\.translated\.net\/get\?q=I%20need%20a%20taxi&langpair=en\|ko$/,
  )
  googleMode = "ok"

  // H11) Every API fails → the original is shown and the event says so.
  googleMode = "reject"
  myMemoryMode = "reject"
  emitTx({text: "This will fail", isFinal: true, source: "cloud", language: "en-US"})
  await sleep(80)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 9)
  assert.equal(st.history[8]?.translated, "This will fail", "falls back to the original when every API fails")
  assert.match(st.lastEvent || "", /직접 번역 실패/)
  googleMode = "ok"
  myMemoryMode = "ok"

  // H12) A genuine stream line switches the badge back to 번역 스트림.
  onTr3({
    text: "천만에요",
    originalText: "You're welcome",
    isFinal: true,
    sourceLanguage: "en-US",
    targetLanguage: "ko-KR",
    utteranceId: "u12",
  })
  await sleep(40)
  await tick(fake3)
  st = await stateOf(fake3)
  assert.equal(st.history.length, 10)
  assert.equal(st.history[9]?.translated, "천만에요")
  assert.equal(st.lastSource, "translation", "badge returns to 번역 스트림")

  // ── I) v1.3.0 한 화면 줄 수 설정 + 호스트 capacity 추적 ──────────────
  const fake4 = fakeSession<Channels>()
  fake4.connect(true, "Even Realities G2")
  await startMiniapp(fake4.session)
  await tick(fake4)
  setCapabilities(fake4, G2_CAPS)
  await tick(fake4)
  await fake4.request("clearHistory", {})
  let s4 = (await fake4.request("getState", {})) as AppState
  s4 = (await fake4.request("setSettings", {settings: {...s4.settings, autoScroll: false, scrollSpeed: "normal", showOriginal: true, screenRows: "auto"}})) as AppState
  await tick(fake4)
  const emit4 = async (data: TranslationData): Promise<void> => {
    fake4.emit(fake4.session.translation.to, data)
    await tick(fake4)
  }
  for (let i = 1; i <= 4; i++) await emit4(tr(`새 문장 ${i}입니다`, {originalText: `New sentence number ${i}`}))
  let l4 = board(fake4).lines
  assert.equal(l4.length, 7, "v1.3.0 default auto: 8 rows → [w/n] + 6 content rows")
  assert.match(l4[0] || "", /^\[\d+\/\d+\]$/, "progress row on top while scrolling")
  s4 = await stateOf(fake4)
  assert.equal(s4.scroll?.viewport, 6, "auto default → 7 total rows = 1 progress + 6 content")
  assert.equal(s4.scroll?.windows, 3, "8 rows / 6-row window = 3 windows")

  // Phone pins 5줄 → 4 content rows; 8줄 → 7 content rows.
  s4 = (await fake4.request("setSettings", {settings: {...s4.settings, screenRows: 5}})) as AppState
  l4 = board(fake4).lines
  assert.equal(l4.length, 5, "5줄 setting → [w/n] + 4 content rows")
  assert.equal(s4.scroll?.viewport, 4, "5 total rows → 4 content rows")
  s4 = (await fake4.request("setSettings", {settings: {...s4.settings, screenRows: 8}})) as AppState
  l4 = board(fake4).lines
  assert.equal(l4.length, 8, "8줄 setting → all 8 rows fit one screen (no [w/n])")
  assert.equal(s4.scroll?.overflow, false, "8 rows = 8 total → fits without scrolling")
  assert.equal(s4.scroll?.viewport, 8, "8 total rows → 8 content rows while everything fits")

  // Host textLayout capacity (자동 = 최대): capacity 5 → 4 content rows.
  fake4.answer(fake4.session.display.render, async (_els: unknown, opts?: {includeTextLayout?: boolean}) => {
    if (opts?.includeTextLayout) {
      return {status: "displayed", textLayout: {tr: {lines: [], lineStarts: [], capacity: 5, truncated: false}}}
    }
    return {status: "displayed"}
  })
  s4 = (await fake4.request("setSettings", {settings: {...s4.settings, screenRows: "auto"}})) as AppState
  const rendersBefore4 = fake4.calls.filter((c) => c.api === "display.render").length
  s4 = (await fake4.request("rerender", {})) as AppState
  const probe4 = fake4.calls.filter((c) => c.api === "display.render")[rendersBefore4]
  assert.equal(
    (probe4?.args[1] as {includeTextLayout?: boolean} | undefined)?.includeTextLayout,
    true,
    "v1.3.0: capacity probe asks includeTextLayout: true",
  )
  l4 = board(fake4).lines
  assert.equal(l4.length, 5, "host capacity 5 → [w/n] + 4 content rows")
  assert.equal(s4.scroll?.viewport, 4, "viewport follows the host capacity")
  stopTimersForTest()

  globalThis.fetch = realFetch
  console.log("✓ pickle_translate smoke test passed (v1.3.0: 7-row default, host capacity, screen rows 5~8)")
}

await main()
