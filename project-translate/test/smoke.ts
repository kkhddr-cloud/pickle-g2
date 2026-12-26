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
 *  - UI RPCs, display diagnostics, persistence across a reload.
 */

import assert from "node:assert/strict"
import {fakeSession} from "@mentra/miniapp/testing"
import type {TranslationData} from "@mentra/miniapp/background"
import type {AppState, Channels} from "../src/shared/channels"
import {getStateForTest, startMiniapp} from "../src/background/app"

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
  assert.deepEqual(el.box, {x: 8, y: 6, w: 560, h: 276}, "board box = canvas inset 8px / 6px")
  assert.equal(el.style?.textWindow, "end", "newest text stays visible at the bottom")
  assert.equal(el.style?.breakMode, "word")
  return {el, lines: el.text.split("\n")}
}

function em(text: string): number {
  let n = 0
  for (const ch of text) n += ch.charCodeAt(0) < 0x80 ? 0.55 : 1
  return n
}

/** Let the background's async event chain (render → persist → push) finish. */
async function tick(fake: Fake, ms = 15): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
  await fake.settled(10)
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
  assert.equal(renderCalls(fake).length, 1, "initial render")
  assert.deepEqual(board(fake).lines, ["🎧 듣는 중… 자동 → 한국어"], "idle placeholder on the glasses")

  let st = await stateOf(fake)
  assert.deepEqual(st.settings, {sourceLang: "auto", targetLang: "ko", showOriginal: true, paused: false}, "defaults")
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

  // Capabilities arrive late → the app re-renders on its own.
  let rendersBefore = renderCalls(fake).length
  setCapabilities(fake, G2_CAPS)
  await tick(fake)
  assert.equal(renderCalls(fake).length, rendersBefore + 1, "capabilities event triggers re-render")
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
  assert.ok(lines.every((l) => em(l) <= 18 + 1e-9), "every row fits the 18em glasses row")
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
  assert.equal(board(fake).lines.length, 5, "originals back: 2 rows × 2 + 1 row")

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
    settings: {sourceLang: "en", targetLang: "ja", showOriginal: true, paused: false},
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
    settings: {sourceLang: "auto", targetLang: "zh", showOriginal: true, paused: false},
  })) as AppState
  await tick(fake)
  assert.equal(activeTo, 1, "auto source → to() again")
  assert.equal(activeFromTo, 0, "fromTo subscription stopped")
  assert.equal(toCalls[toCalls.length - 1], "zh-CN")

  // Paused through settings → no subscription; unpaused → subscribed again.
  st = (await fake.request("setSettings", {
    settings: {sourceLang: "auto", targetLang: "zh", showOriginal: true, paused: true},
  })) as AppState
  await tick(fake)
  assert.equal(active(), 0, "paused from the UI → unsubscribed")
  assert.equal(board(fake).lines[board(fake).lines.length - 1], "⏸ 일시정지 · 길게 눌러 재개")
  st = (await fake.request("setSettings", {
    settings: {sourceLang: "auto", targetLang: "zh", showOriginal: true, paused: false},
  })) as AppState
  await tick(fake)
  assert.equal(activeTo, 1, "unpaused from the UI → subscribed again")
  assert.equal(toCalls[toCalls.length - 1], "zh-CN", "still Chinese")

  // Unknown language codes fall back to the defaults and re-subscribe to ko.
  st = (await fake.request("setSettings", {
    settings: {sourceLang: "fr" as never, targetLang: "de" as never, showOriginal: true, paused: false},
  })) as AppState
  await tick(fake)
  assert.equal(st.settings.sourceLang, "auto", "unknown source language → auto")
  assert.equal(st.settings.targetLang, "ko", "unknown target language → ko")
  assert.equal(toCalls[toCalls.length - 1], "ko-KR", "re-subscribed to the Korean target")
  assert.equal(active(), 1, "still exactly one live subscription")

  // ── E) Wrapping + row budget (7 rows on G2) ──────────────────────────────
  st = (await fake.request("clearHistory", {})) as AppState
  await tick(fake)
  assert.equal(st.history.length, 0)
  const longOrig =
    "The quick brown fox jumps over the lazy dog near the river bank every single morning before breakfast"
  const longTr =
    "빠른 갈색 여우가 아침 식사 전에 매일 아침 강둑 근처에서 게으른 개를 뛰어넘습니다 그리고 다시 집으로 돌아옵니다"
  await emitTo(tr(longTr, {originalText: longOrig}))
  lines = board(fake).lines
  assert.ok(lines.length <= 7, `row budget: ${lines.length} rows`)
  assert.ok(lines.length >= 6, "a long sentence wraps across several rows")
  assert.ok(lines.every((l) => em(l) <= 18 + 1e-9), "wrapped rows never exceed 18em")
  assert.equal(lines[lines.length - 1]?.endsWith("돌아옵니다") || lines[lines.length - 1]?.endsWith("→"), true)
  assert.ok(lines.join(" ").includes("→"), "translation rows carry the arrow")

  // Four more finals → the board keeps only the newest window (7 rows), newest last.
  for (let i = 1; i <= 4; i++) {
    await emitTo(tr(`새 문장 ${i}입니다`, {originalText: `New sentence number ${i}`}))
  }
  lines = board(fake).lines
  assert.equal(lines.length, 7, "board capped at 7 rows")
  assert.equal(lines[lines.length - 1], "→ 새 문장 4입니다", "newest translation is the bottom row")
  assert.equal(lines[lines.length - 2], "New sentence number 4", "its original sits right above")
  assert.equal(lines.some((l) => l.includes("fox")), false, "old lines scroll off the board")
  assert.equal((await stateOf(fake)).history.length, 5, "history keeps all 5 lines")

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

  console.log("✓ pickle_translate smoke test passed")
}

await main()
