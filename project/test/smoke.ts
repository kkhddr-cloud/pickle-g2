/**
 * Smoke test — drives the real background logic with the SDK's fake session
 * (no phone, no glasses).  Run: bun run test/smoke.ts
 *
 * v1.0.4: unified checklist + field dictation on ONE board (header + 6 body
 * lines), auto-scroll (the newest dictated window is always on screen) and
 * always-on voice (control commands, check/uncheck, dictation + auto-check).
 *
 * v1.0.5: dictation signal filters (trigger 호출어 / smart 개체·축산 / all),
 * 받아쓰기 ON/OFF ("받아쓰기 켜/꺼", "마이크 켜/꺼") and the mic badge in the
 * glasses header.
 *
 * v1.0.6: end-of-visit voice controls — "피클로 보내" (copyToClipboard +
 * share) and "새로 시작" / "화면 비워" (wipe checklist + notes, 2s banner).
 *
 * v1.1.0: cow history lookup from the glasses mic (조회/이력/번/소/농장명 +
 * bare 4-digit) shown as a history overlay (single / multi match / no match /
 * no DB), closed by single tap or 닫아·목록·체크리스트·복귀. The cow DB is
 * loaded from the phone UI and stored in session.storage only.
 *
 * v1.2.0: auto-scroll — every logical line wraps to ~20em, only 4 body rows
 * fit on the glasses (header + 4 = 5 rows), and content taller than that slides
 * down one row per interval (slow 4s / normal 2.5s / fast 1.5s) with a `[w/n]`
 * indicator, holding at the end then looping. Voice: 스크롤 멈춰/켜 · 다음 · 다시
 * 처음. 📄 긴 글/피클 답변 overlay (showDoc/closeDoc) + scrollStep RPC.
 *
 * v1.3.0: 한 화면 줄 수 최대화 — full-height board box (y=0, h=288), default 7
 * total rows (1 header + 6 body) instead of 4, host textLayout.board.capacity
 * when reported (auto), phone setting 자동(최대)/5/6/7/8줄. Voice: no
 * transcription.configure() (it stalled the stream); forLanguage("ko-KR") first
 * with on() fallback, voiceLang switch, 구독 상태 + 마지막 인식 diagnostics and
 * interim 표시 (🎙 듣는 중).
 */

import assert from "node:assert/strict"
import {fakeSession} from "@mentra/miniapp/testing"
import type {AppState, Channels, DisplayDiagnostics} from "../src/shared/channels"
import {scrollTickForTest, startMiniapp, stopTimersForTest} from "../src/background/app"
import {parseCowDb, searchCows, todayISO} from "../src/shared/cowdb"
import {
  filterDictation,
  isHistoryClose,
  isScrollCommand,
  matchDictationCommand,
  normalizeDictation,
  parseCowLookup,
} from "../src/shared/voice"
import {HEADER_MAX_UNITS, LINE_MAX_UNITS, scrollInfoFor, textWidth as emWidth, wrapText} from "../src/shared/scroll"

type Frame = Array<{id?: string; type?: string; text?: string; box?: unknown; style?: Record<string, unknown>}>
type Fake = ReturnType<typeof fakeSession<Channels>>

const G2_CAPS = {
  display: {width: 576, height: 288, canPosition: true, maxTextElements: 4},
}

function renderCalls(fake: Fake) {
  return fake.calls.filter((c) => c.api === "display.render").map((c) => c.args as unknown[])
}

function lastFrame(fake: Fake): Frame {
  const calls = renderCalls(fake)
  return calls[calls.length - 1][0] as Frame
}

function board(fake: Fake) {
  const frame = lastFrame(fake)
  assert.equal(frame.length, 1, "board is a single element")
  const el = frame[0] as {id?: string; type?: string; text: string; box: Record<string, number>; style?: Record<string, unknown>}
  assert.equal(el.type, "text")
  assert.equal(el.id, "board")
  assert.deepEqual(el.box, {x: 2, y: 0, w: 572, h: 288}, "v1.3.0: board box fills the full canvas height (2px side margins)")
  assert.equal(el.style?.breakMode, "word")
  const lines = el.text.split("\n")
  assert.equal(el.style?.maxLines, lines.length, "maxLines matches the rows drawn (never clipped)")
  assert.ok(lines.length <= 8, `v1.3.0: 7 total rows by default, up to 8 when pinned on the phone (got ${lines.length})`)
  return {el, lines}
}

/** The single board element of the last frame, with its own maxLines (history overlay uses 2–7). */
function frameText(fake: Fake) {
  const frame = lastFrame(fake)
  assert.equal(frame.length, 1, "single board element")
  const el = frame[0] as {id?: string; type?: string; text: string; style?: Record<string, unknown>}
  assert.equal(el.type, "text")
  assert.equal(el.id, "board")
  return {lines: el.text.split("\n"), maxLines: el.style?.maxLines, text: el.text}
}

async function hear(fake: Fake, text: string, isFinal = true) {
  fake.hear(text, isFinal)
  await fake.settled(20)
}

/** v1.2.0 — say "다시 처음" (scroll back to the top of the current view). */
async function emitScrollToTop(fake: Fake) {
  await hear(fake, "다시 처음")
}

async function stateOf(fake: Fake): Promise<AppState> {
  return (await fake.request("getState", {})) as AppState
}

/** Simulate the host announcing glasses capabilities (fakeSession has no setter). */
function setCapabilities(fake: Fake, caps: typeof G2_CAPS | null): void {
  Object.defineProperty(fake.session, "capabilities", {value: caps, configurable: true, writable: true})
  fake.emitEvent("capabilities", caps)
}

async function main() {
  const fake = fakeSession<Channels>()
  // Connected glasses whose capabilities block has not arrived yet (display null).
  fake.connect(true, "Even Realities G2")
  await startMiniapp(fake.session)
  await fake.settled(20)

  // 0) Initial state: empty checklist + no notes → clear frame.
  assert.equal(renderCalls(fake).length, 1, "initial render")
  assert.deepEqual(renderCalls(fake)[0][0], [], "initial frame is empty")

  let st = await stateOf(fake)
  assert.equal(st.items.length, 0)
  assert.equal(st.notes.length, 0)
  assert.ok(st.displayDebug, "displayDebug is always present")
  assert.match(st.displayDebug || "", /화면 정보 없음/, "no display capabilities yet → assumed size")
  assert.equal(st.displayDiag?.ready, false, "displayDiag.ready false until capabilities.display arrives")
  assert.equal(st.settings.dictateEnabled, true, "v1.0.5: dictation on by default")
  assert.equal(st.settings.dictateFilter, "trigger", "v1.0.5: default filter = trigger (wake word)")
  assert.equal(st.settings.autoScroll, true, "v1.2.0: auto-scroll on by default")
  assert.equal(st.settings.scrollSpeed, "normal", "v1.2.0: default scroll speed = normal (2.5s)")
  assert.equal(st.settings.screenRows, "auto", "v1.3.0: 한 화면 줄 수 default = auto (host capacity / 7 rows)")
  assert.equal(st.settings.voiceLang, "ko", "v1.3.0: voice stream default = Korean forLanguage('ko-KR')")
  assert.equal(
    fake.calls.filter((c) => c.api === "transcription.configure").length,
    0,
    "v1.3.0: transcription.configure() is not called (it stalled the mic stream)",
  )

  // Capabilities arrive late → the app re-renders on its own.
  let rendersBefore = renderCalls(fake).length
  setCapabilities(fake, G2_CAPS)
  await fake.settled(20)
  assert.equal(renderCalls(fake).length, rendersBefore + 1, "capabilities event triggers re-render")
  st = await stateOf(fake)
  assert.equal(st.displayDiag?.ready, true)
  assert.equal(st.displayDiag?.width, 576)
  assert.equal(st.displayDiag?.height, 288)
  assert.equal(st.displayDiag?.canPosition, true)
  assert.equal(st.displayDebug, "안경: 576×288 · cleared", "empty → cleared frame")
  // The middle sections drive scroll steps explicitly; the real timer stays off
  // (the v1.2.0 section turns it on and checks a real tick).
  st = (await fake.request("setSettings", {settings: {...st.settings, autoScroll: false}})) as AppState
  assert.equal(st.settings.autoScroll, false, "auto-scroll can be turned off from the phone")

  // 1) Pickle notification → parsed and pinned (no durationMs), single board element.
  fake.emit(fake.session.phone.notifications.on, {
    notificationId: "n-1",
    app: "Pickle",
    packageName: "com.pickle.app",
    title: "Pickle",
    content: "여성일 체크리스트\n- 0612 수정\n- 0231 낭종\n- 0455 감정",
    priority: "high",
    timestamp: Date.now(),
  })
  await fake.settled(20)

  let calls = renderCalls(fake)
  let last = calls[calls.length - 1]
  let opts = last[1] as {durationMs?: number} | undefined
  assert.equal(opts && opts.durationMs, undefined, "no durationMs → pinned")
  let {lines} = board(fake)
  assert.equal(lines.length, 5, "header + 4 checklist items (no notes yet)")
  assert.equal(lines[0], "✓ 0/4 · ✎ 0 · 🎙대기", "header: ✓완료/전체 · ✎메모수 · mic filter badge (long default title omitted)")
  assert.equal(lines[1], "□ 여성일 체크리스트")
  assert.equal(lines[2], "□ 0612 수정")
  assert.equal(lines[4], "□ 0455 감정")

  st = await stateOf(fake)
  assert.equal(st.displayDebug, "안경: 576×288 · displayed")
  assert.equal(st.displayDiag?.degraded, false)

  // "ready" event also re-renders.
  rendersBefore = renderCalls(fake).length
  fake.emitEvent("ready", undefined)
  await fake.settled(20)
  assert.equal(renderCalls(fake).length, rendersBefore + 1, "ready event re-renders")

  // 2) UI RPC: toggle an item, read state.
  st = await stateOf(fake)
  assert.equal(st.items.length, 4)
  assert.equal(st.notifications.length, 1)
  const target = st.items[2] as {id: string; text: string}
  st = (await fake.request("toggleItem", {id: target.id})) as AppState
  assert.equal(st.items[2]?.done, true)
  lines = board(fake).lines
  assert.equal(lines[3], "✓ 0231 낭종", "glasses synced on check")
  assert.match(lines[0] as string, /✓ 1\/4 · ✎ 0/)

  // 3) Single tap on glasses checks the next unchecked item on this page.
  fake.emit(fake.session.input.onTouch, {kind: "single_tap"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.items[0]?.done, true, "single tap checks first unchecked on page")
  assert.equal(st.items[2]?.done, true, "already checked stays")
  lines = board(fake).lines
  assert.equal(lines[1], "✓ 여성일 체크리스트")
  assert.match(lines[0] as string, /✓ 2\/4/)

  // Double tap undoes last.
  fake.emit(fake.session.input.onTouch, {kind: "double_tap"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.items[0]?.done, false, "double tap undo")
  assert.equal(board(fake).lines[1], "□ 여성일 체크리스트")

  // 4) Long checklist only → pagination 6 per page; v1.3.0: one page = 6 body
  //    rows + 1 header, all 7 rows fit one full-height screen (no scrolling).
  const long = Array.from({length: 10}, (_, i) => `0${100 + i} 항목${i + 1}`).join("\n")
  st = (await fake.request("setText", {text: long, title: "여성일"})) as AppState
  assert.equal(st.items.length, 10)
  assert.equal(st.pages, 2, "10 items / 6 per page = 2 pages (checklist only)")
  lines = board(fake).lines
  assert.equal(lines.length, 7, "v1.3.0: header + 6 items on page 1 = 7 rows (one full screen)")
  assert.equal(lines[0], "여성일 · ✓ 0/10 · ✎ 0 · 🎙대기", "header: title + counts + mic (no [w/n] while everything fits)")
  assert.equal(lines[6], "□ 0105 항목6", "page 1 shows items 1–6 in one screen")
  assert.equal(st.scroll?.overflow, false, "6 body rows fit the 7-row screen → no scrolling")
  assert.equal(st.scroll?.windows, 1)
  assert.deepEqual(st.scroll?.visible, lines.slice(1), "phone preview = rows on the glasses")

  fake.emit(fake.session.input.onTouch, {kind: "swipe_up"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.page, 1, "swipe_up → next page")
  lines = board(fake).lines
  assert.equal(lines.length, 5, "header + 4 items on page 2 (fits one screen)")
  assert.equal(lines[4], "□ 0109 항목10")
  assert.equal(st.scroll?.overflow, false, "4 rows → no scrolling needed on page 2")

  // 4b) Always-on voice (no "기록 시작" / "기록 끝" switch): check commands,
  //     dictation, auto-check and auto-scroll all in ONE unified flow.
  const voiceList = [
    "0612 수정",
    "0231 낭종",
    "0455 감정",
    "3745 낭종",
    "3746 검진",
    "0111 추가",
    "0222 추가",
    "0333 추가",
    "여성일 마무리",
  ].join("\n")
  st = (await fake.request("setText", {text: voiceList, title: "여성일"})) as AppState
  assert.equal(st.items.length, 9)
  assert.equal(st.pages, 2, "9 items / 6 per page (no notes yet)")
  assert.equal(st.page, 0)
  assert.equal(st.notes.length, 0)
  assert.equal(st.settings.voiceControl, true, "voice control defaults on")

  // v1.0.5: the rest of the v1.0.4 unified-voice tests run in "all" mode
  // (every utterance recorded); the filters themselves are tested in §12.
  st = (await fake.request("setSettings", {settings: {...st.settings, dictateFilter: "all"}})) as AppState
  assert.equal(st.settings.dictateFilter, "all")
  assert.match(board(fake).lines[0], /🎙전체$/, "header badge switches to 전체")

  // Interim (isFinal:false) transcripts are ignored — but shown softly on the phone
  // and recorded in the voice diagnostics (마지막 인식).
  await hear(fake, "0612 완료", false)
  st = await stateOf(fake)
  assert.equal(st.items[0]?.done, false, "interim result ignored")
  assert.equal(st.notes.length, 0)
  assert.match(st.lastVoice || "", /🎙 듣는 중: 0612 완료/, "v1.3.0: interim shows 🎙 듣는 중 on the phone")
  assert.equal(st.voice?.subscribed, true, "v1.3.0: voice subscription reported as subscribed")
  assert.equal(st.voice?.state, "subscribed")
  assert.equal(st.voice?.mode, "ko-KR", "v1.3.0: subscribed with forLanguage('ko-KR') like the translate app")
  assert.ok((st.voice?.lastAt || 0) > 0, "v1.3.0: last receive time recorded")
  assert.equal(st.voice?.lastText, "0612 완료")
  assert.equal(st.voice?.lastFinal, false, "interim is flagged as not final")

  // "0612 완료" → checks the item AND leaves the dictated line.
  await hear(fake, "0612 완료")
  st = await stateOf(fake)
  assert.equal(st.items[0]?.done, true, "voice 완료 checks the matching number")
  assert.equal(st.items[1]?.done, false, "other items untouched")
  assert.equal(st.notes.length, 1, "completion also recorded in notes")
  assert.equal(st.notes[0]?.text, "0612 완료")
  assert.match(st.lastVoice || "", /0612 수정/, "lastVoice feedback reflects the command")
  // Now both checklist and dictation share the board: 3 checklist + 3 notes.
  assert.equal(st.pages, 3, "9 items / 3 per page when notes share the board")
  lines = board(fake).lines
  assert.equal(lines[0], "여성일 · ✓ 1/9 · ✎ 1 · 🎙전체", "v1.2.0 wider row: the short list title now fits too")
  assert.equal(lines[1], "✓ 0612 수정")
  assert.equal(lines[2], "□ 0231 낭종")
  assert.equal(lines[3], "□ 0455 감정")
  assert.equal(lines[4], "✎ 0612 완료", "dictated line in the bottom area")
  assert.equal(lines.length, 5)

  // Spaced digits "3 7 4 5" and Korean digit names "영 이 삼 일 완료".
  await hear(fake, "3 7 4 5 완료")
  st = await stateOf(fake)
  assert.equal(st.items[3]?.done, true, '"3 7 4 5 완료" → 3745')
  assert.equal(st.notes[1]?.text, "3745 완료")

  await hear(fake, "영 이 삼 일 완료")
  st = await stateOf(fake)
  assert.equal(st.items[1]?.done, true, "Korean digit names → 0231")
  assert.equal(st.notes[2]?.text, "0231 완료")

  // Several numbers in one sentence.
  await hear(fake, "0455 3746 오케이")
  st = await stateOf(fake)
  assert.equal(st.items[2]?.done, true, "multi-number 1")
  assert.equal(st.items[4]?.done, true, "multi-number 2")
  assert.equal(st.notes.length, 4, "one note for the whole sentence")
  assert.equal(st.notes[3]?.text, "0455 3746 오케이")

  // "해제" / "취소" uncheck but are NEVER stored as notes.
  await hear(fake, "0612 해제")
  st = await stateOf(fake)
  assert.equal(st.items[0]?.done, false, "해제 unchecks")
  assert.equal(st.notes.length, 4, "해제 not stored in notes")
  await hear(fake, "231 취소")
  st = await stateOf(fake)
  assert.equal(st.items[1]?.done, false, '"231 취소" matches 0231')
  assert.equal(st.notes.length, 4, "취소 not stored in notes")

  // A bare number is dictated AND auto-checks that checklist item.
  await hear(fake, "3745")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 5, "bare number dictated")
  assert.equal(st.notes[4]?.text, "3745")
  assert.equal(st.items[3]?.done, true, "already done stays")

  await hear(fake, "0111 1624")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 6)
  assert.equal(st.notes[5]?.text, "0111 1624")
  assert.equal(st.items[5]?.done, true, "number in a dictated line auto-checks the item")

  // Item text match with a completion word.
  await hear(fake, "여성일 마무리 완료")
  st = await stateOf(fake)
  assert.equal(st.items[8]?.done, true, "item text match checks it")
  assert.equal(st.notes.length, 7)
  assert.equal(st.notes[6]?.text, "여성일 마무리 완료")

  // "되돌리기" undoes the last check (not stored).
  await hear(fake, "되돌리기")
  st = await stateOf(fake)
  assert.equal(st.items[8]?.done, false, '"되돌리기" undoes the last check')
  assert.equal(st.notes.length, 7, "되돌리기 not stored")

  // Legacy mode words map to 받아쓰기 켜/꺼 (never stored).
  await hear(fake, "기록 시작")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, true, '"기록 시작" → 받아쓰기 켜짐')
  assert.equal(st.notes.length, 7, "mode words never stored")
  assert.equal(st.items.length, 9, "mode words do not change the checklist")
  await hear(fake, "기록 끝")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, false, '"기록 끝" → 받아쓰기 꺼짐')
  await hear(fake, "기록 시작")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, true, '"기록 시작" → 받아쓰기 켜짐 again')
  assert.equal(st.notes.length, 7, "mode words never stored")

  // Page / screen commands, never stored.
  await hear(fake, "다음 페이지")
  st = await stateOf(fake)
  assert.equal(st.page, 1, '"다음 페이지" → next checklist page')
  assert.equal(st.notes.length, 7)
  await hear(fake, "이전 쪽")
  st = await stateOf(fake)
  assert.equal(st.page, 0, '"이전 쪽" → previous checklist page')

  await hear(fake, "화면 숨겨")
  st = await stateOf(fake)
  assert.equal(st.visible, false, '"화면 숨겨" hides the display')
  assert.deepEqual(lastFrame(fake), [], "hidden → clear frame")
  await hear(fake, "화면 켜")
  st = await stateOf(fake)
  assert.equal(st.visible, true, '"화면 켜" shows again')
  assert.equal(lastFrame(fake)[0]?.id, "board")

  // Voice control off → commands ignored; on again → works.
  st = (await fake.request("setSettings", {settings: {...st.settings, voiceControl: false}})) as AppState
  assert.equal(st.settings.voiceControl, false)
  await hear(fake, "0222 완료")
  st = await stateOf(fake)
  assert.equal(st.items[6]?.done, false, "voice off → ignored")
  assert.equal(st.notes.length, 7, "voice off → no note either")

  st = (await fake.request("setSettings", {settings: {...st.settings, voiceControl: true}})) as AppState
  await hear(fake, "0222 완료")
  st = await stateOf(fake)
  assert.equal(st.items[6]?.done, true, "voice on again → works")
  assert.equal(st.notes.length, 8)

  // "3745 취소" unchecks and is not stored.
  await hear(fake, "3745 취소")
  st = await stateOf(fake)
  assert.equal(st.items[3]?.done, false, "3745 취소 unchecks")
  assert.equal(st.notes.length, 8, "3745 취소 not stored")

  // "방금 삭제" drops the last note and is not stored.
  await hear(fake, "방금 삭제")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 7, "방금 삭제 removes the last line")
  assert.equal(st.notes.some((n) => n.text.indexOf("삭제") !== -1), false, "command not stored")
  assert.match(st.lastVoice || "", /삭제/)

  // Long press hides, long press again shows.
  fake.emit(fake.session.input.onTouch, {kind: "long_press"})
  await fake.settled(20)
  assert.deepEqual(lastFrame(fake), [], "hidden → clear frame")
  fake.emit(fake.session.input.onTouch, {kind: "long_press"})
  await fake.settled(20)
  assert.equal(lastFrame(fake)[0]?.id, "board", "shown again")

  // 5) Auto-scroll, dictation only (checklist cleared).
  st = (await fake.request("clearAll", {})) as AppState
  assert.equal(st.items.length, 0)
  st = (await fake.request("clearNotes", {})) as AppState
  assert.equal(st.notes.length, 0)
  assert.deepEqual(lastFrame(fake), [], "nothing left → clear frame")

  assert.equal(normalizeDictation("3 7 4 5"), "3745", "spaced digits join")
  assert.equal(normalizeDictation("삼칠사오"), "3745", "Korean digit run → digits")
  assert.equal(normalizeDictation("구 일 공 사 3745"), "9104 3745", "Korean digits keep the next number separate")
  assert.equal(normalizeDictation("1234 공태 피지"), "1234 공태 피지", "공태 · 피지 stay words")

  const dictated = [
    "9104 임신",
    "4496 1646 sf",
    "1234 공태 피지",
    "9010 무발정",
    "9020 임신",
    "9030 공태",
    "9040 피지",
    "9050 수정",
  ]
  for (const line of dictated) await hear(fake, line)
  st = await stateOf(fake)
  assert.deepEqual(
    st.notes.map((n) => n.text),
    dictated,
    "each field utterance is one note line (no mode switch needed)",
  )
  assert.ok((st.notes[0]?.ts || 0) > 0, "note carries a timestamp")
  assert.equal(st.pages, 1, "checklist empty")
  assert.equal(st.notesPages, 2, "8 notes / 6 per window = 2 windows (v1.3.0: 6 rows per window)")
  assert.equal(st.notesPage, 0, "newest window is shown")
  lines = board(fake).lines
  assert.equal(lines.length, 7, "v1.3.0: header + newest 6 notes = 7 rows (one full screen)")
  assert.equal(lines[0], "✎ 8 · 1/2 · 🎙전체", "header: notes · window · mic (no [w/n] while everything fits)")
  assert.equal(lines[1], "1234 공태 피지", "newest 6 notes start at row 1")
  assert.equal(lines[6], "9050 수정", "latest line at the bottom")
  assert.equal(st.scroll?.overflow, false)
  assert.equal(st.scroll?.rows, 6, "newest 6 notes = 6 wrapped rows")
  assert.equal(st.scroll?.window, 1, "all 6 body rows fit one screen")

  // 9th line → old lines scroll up, the new line is visible at the bottom.
  await hear(fake, "9060 검진")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 9)
  assert.equal(st.notesPage, 0)
  lines = board(fake).lines
  assert.equal(lines.length, 7)
  assert.equal(lines[1], "9010 무발정", "window = newest 6 notes")
  assert.equal(lines[5], "9050 수정")
  assert.equal(lines[6], "9060 검진", "new line visible at the bottom")
  assert.equal(lines[0], "✎ 9 · 1/2 · 🎙전체")

  // Older window only on manual back-paging.
  await hear(fake, "다음 페이지")
  st = await stateOf(fake)
  assert.equal(st.page, 0, "no checklist pages → pages the dictation")
  assert.equal(st.notesPage, 1, "다음 페이지 → older dictation window")
  assert.equal(st.notes.length, 9, "page command never stored")
  lines = board(fake).lines
  assert.equal(lines.length, 4, "header + 3 older lines")
  assert.equal(lines[1], "9104 임신")
  await hear(fake, "이전 페이지")
  st = await stateOf(fake)
  assert.equal(st.notesPage, 0, "이전 페이지 → newest window again")

  // Swipes / triple tap on glasses (dictation only).
  fake.emit(fake.session.input.onTouch, {kind: "swipe_up"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.notesPage, 1, "swipe_up → older dictation window")
  fake.emit(fake.session.input.onTouch, {kind: "swipe_down"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.notesPage, 0)
  fake.emit(fake.session.input.onTouch, {kind: "swipe_up"})
  await fake.settled(20)
  fake.emit(fake.session.input.onTouch, {kind: "triple_tap"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.notesPage, 0, "triple tap → newest window")

  // A new line while viewing an older window snaps back to the newest one.
  await hear(fake, "다음 페이지")
  st = await stateOf(fake)
  assert.equal(st.notesPage, 1)
  await hear(fake, "9070 무발정")
  st = await stateOf(fake)
  assert.equal(st.notesPage, 0, "new note auto-scrolls to the newest window")
  assert.equal(st.notes.length, 10)
  lines = board(fake).lines
  assert.equal(lines[6], "9070 무발정", "newest line visible at the bottom")
  assert.equal(lines[1], "9020 임신", "window = last 6 notes (all fit one screen)")
  assert.equal(st.scroll?.row, 0, "all 6 body rows fit → top row 0")

  // 6) Simultaneous display & action: checklist page (≤3) + newest notes (≤3).
  st = (await fake.request("clearNotes", {})) as AppState
  assert.equal(st.notes.length, 0)
  const simList = ["0612 수정", "0231 낭종", "0455 감정", "3745 낭종", "3746 검진"].join("\n")
  st = (await fake.request("setText", {text: simList, title: "여성일"})) as AppState
  lines = board(fake).lines
  assert.equal(lines.length, 6, "v1.3.0: 5 items + header = 6 rows → one screen")
  assert.equal(lines[0], "여성일 · ✓ 0/5 · ✎ 0 · 🎙전체", "header: title + counts + mic (no indicator while it fits)")
  assert.equal(lines[5], "□ 3746 검진", "all 5 items on the first screen")

  // "3745 임신": dictated AND auto-checks 3745.
  await hear(fake, "3745 임신")
  st = await stateOf(fake)
  assert.equal(st.items[3]?.done, true, "dictated number auto-checks the checklist item")
  assert.equal(st.notes[0]?.text, "3745 임신")
  assert.equal(st.pages, 2, "5 items / 3 per page when the board is shared")
  lines = board(fake).lines
  assert.equal(lines[0], "여성일 · ✓ 1/5 · ✎ 1 · 🎙전체")
  assert.equal(lines[1], "□ 0612 수정", "checklist top area")
  assert.equal(lines[3], "□ 0455 감정")
  assert.equal(lines[4], "✎ 3745 임신", "dictation bottom area")
  assert.equal(lines.length, 5)

  await hear(fake, "4496 1646 sf")
  await hear(fake, "9104 임신")
  st = await stateOf(fake)
  lines = board(fake).lines
  assert.equal(lines.length, 7, "3 checklist + 3 notes + header = 7 rows → fits, no scroll")
  assert.equal(lines[0], "여성일 · ✓ 1/5 · ✎ 3 · 🎙전체")
  assert.equal(lines[1], "□ 0612 수정", "checklist top area")
  assert.equal(lines[3], "□ 0455 감정")
  assert.equal(lines[4], "✎ 3745 임신")
  assert.equal(lines[5], "✎ 4496 1646 sf")
  assert.equal(lines[6], "✎ 9104 임신")

  // 4 notes → the oldest of the 3-note window scrolls off.
  await hear(fake, "1234 공태 피지")
  st = await stateOf(fake)
  assert.equal(st.notesPages, 2, "4 notes / 3 per window = 2 windows")
  lines = board(fake).lines
  assert.equal(lines[0], "여성일 · ✓ 1/5 · ✎ 4 · 🎙전체")
  assert.equal(lines[4], "✎ 4496 1646 sf", "notes area keeps the newest 3 notes")
  assert.equal(lines[5], "✎ 9104 임신")
  assert.equal(lines[6], "✎ 1234 공태 피지")

  await hear(fake, "9070 무발정")
  st = await stateOf(fake)
  lines = board(fake).lines
  assert.equal(lines.length, 7)
  assert.equal(lines[4], "✎ 9104 임신")
  assert.equal(lines[5], "✎ 1234 공태 피지")
  assert.equal(lines[6], "✎ 9070 무발정", "latest dictated line always at the bottom")

  // Swipe to checklist page 2 (items 4–5, 3 per page).
  fake.emit(fake.session.input.onTouch, {kind: "swipe_up"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.page, 1)
  lines = board(fake).lines
  assert.equal(lines.length, 6, "2 items + 3 notes + header = 6 rows → one screen")
  assert.equal(lines[0], "여성일 · ✓ 1/5 · ✎ 5 · 🎙전체")
  assert.equal(lines[1], "✓ 3745 낭종")
  assert.equal(lines[2], "□ 3746 검진")
  assert.equal(lines[3], "✎ 9104 임신")

  // "3746 완료" checks item 5 on the current page and records the line.
  await hear(fake, "3746 완료")
  st = await stateOf(fake)
  assert.equal(st.items[4]?.done, true)
  assert.equal(st.notes.length, 6)
  assert.equal(st.notes[5]?.text, "3746 완료")
  assert.equal(st.notesPage, 0)
  lines = board(fake).lines
  assert.equal(lines[2], "✓ 3746 검진", "last checklist row + newest notes together")
  assert.equal(lines[5], "✎ 3746 완료")

  // "3745 취소" unchecks across pages and adds no note.
  await hear(fake, "3745 취소")
  st = await stateOf(fake)
  assert.equal(st.items[3]?.done, false, "취소 works off the current page too")
  assert.equal(st.notes.length, 6, "취소 not stored")

  // "0455 완료" checks an item on page 1 from page 2, too.
  await hear(fake, "0455 완료")
  st = await stateOf(fake)
  assert.equal(st.items[2]?.done, true)
  assert.equal(st.notes.length, 7)

  // Double tap undoes the last check (3745 from single tap below → etc.)
  fake.emit(fake.session.input.onTouch, {kind: "triple_tap"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.page, 0, "triple tap → first checklist page")

  // 7) v1.2.0 — long lines wrap to ~20em rows (no … truncation) and scroll.
  const longItem = "가나다라마바사아자차카타파하가나다라마바사아자차카타파하"
  const truncList = [longItem, "0231 낭종", "0455 감정", "3745 낭종", "3746 검진", "0111 추가", "0222 추가"].join(
    "\n",
  )
  st = (await fake.request("setText", {text: truncList, title: "긴목록"})) as AppState
  lines = board(fake).lines
  assert.equal(lines.length, 7, "v1.3.0: header + 6-row window")
  assert.equal(lines[0], "긴목록 · ✓ 0/7 · ✎ 7 [1/2] · 🎙전체", "8 rows (long item wraps to 2) → 2 windows alongside the 3-note window")
  assert.equal(lines.some((l) => l.endsWith("…")), false, "v1.2.0: nothing is shortened with …")
  assert.ok(lines.slice(1).every((l) => emWidth(l) <= LINE_MAX_UNITS + 1e-9), "every wrapped row fits the 54-unit (Korean 27자) glasses row")
  assert.ok((lines[1] as string).startsWith("□ 가나다"), "long item row 1 starts with the check box")
  assert.equal(lines[2], "타파하", "v1.2.0: row 1 holds □ + 25자 (53 units), the remaining 3자 continue on the next row — nothing clipped")
  const newestNote = `✎ ${st.notes[st.notes.length - 1]?.text}`
  st = (await fake.request("setSettings", {settings: {...st.settings, autoScroll: true}})) as AppState
  assert.equal(st.scroll?.windows, 2, "8 rows / 6-body-row window = 2 windows")
  for (let i = 0; i < 20; i++) {
    const cur = await stateOf(fake)
    if (cur.scroll?.window === cur.scroll?.windows) break
    await scrollTickForTest()
  }
  st = await stateOf(fake)
  assert.equal(st.scroll?.window, st.scroll?.windows, "scrolling reaches the last window")
  assert.equal((st.scroll?.visible || []).includes(newestNote), true, "newest note visible at the end")
  await emitScrollToTop(fake)
  st = (await fake.request("setSettings", {settings: {...st.settings, autoScroll: false}})) as AppState
  assert.equal(st.scroll?.window, 1, "'다시 처음' → back on the first window")

  // 8) Keyword-matched notification replaces and pins; non-match ignored.
  fake.emit(fake.session.phone.notifications.on, {
    notificationId: "n-2",
    app: "카카오톡",
    packageName: "com.kakao.talk",
    title: "권영학",
    content: "[x] 0412 감정\n□ 0520 수정",
    priority: "",
    timestamp: Date.now(),
  })
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.title, "권영학")
  assert.equal(st.items.length, 2)
  assert.equal(st.items[0]?.done, true, "[x] parsed as done")
  assert.equal(st.sourceId, "notif:n-2")
  assert.equal(st.page, 0)
  assert.equal(st.notifications.length, 2)
  lines = board(fake).lines
  assert.equal(lines[0], "권영학 · ✓ 1/2 · ✎ 7 · 🎙전체", "header: title + counts + mic (2 items + 3 notes = 5 rows)")
  assert.equal(lines[1], "✓ 0412 감정")
  assert.equal(lines[2], "□ 0520 수정")
  assert.equal(lines[3], "✎ 9070 무발정", "latest 3 notes still below the checklist")

  // Non-matching notification is ignored.
  fake.emit(fake.session.phone.notifications.on, {
    notificationId: "n-3",
    app: "시계",
    packageName: "com.android.deskclock",
    title: "알람",
    content: "오전 7시",
    priority: "",
    timestamp: Date.now(),
  })
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.notifications.length, 2, "unmatched ignored")

  // 9) Pin an older notification; delete one; settings; clear.
  st = (await fake.request("pinNotification", {id: "n-1"})) as AppState
  assert.equal(st.items.length, 4)
  assert.equal(st.sourceId, "notif:n-1")

  st = (await fake.request("setSettings", {settings: {...st.settings, autoPin: false}})) as AppState
  assert.equal(st.settings.autoPin, false)
  st = (await fake.request("setSettings", {settings: {...st.settings, autoPin: true}})) as AppState

  st = (await fake.request("deleteNotification", {id: "n-2"})) as AppState
  assert.equal(st.notifications.length, 1)

  // 10) Render diagnostics: blocked / degraded → UI badge; rerender RPC.
  rendersBefore = renderCalls(fake).length
  fake.answer(fake.session.display.render, async () => ({status: "blocked", reason: "owned-by-other"}))
  st = (await fake.request("rerender", {})) as AppState
  assert.equal(renderCalls(fake).length, rendersBefore + 1, "rerender forces a render call")
  assert.equal(st.displayDiag?.status, "blocked")
  assert.equal(st.displayDiag?.reason, "owned-by-other")
  assert.equal(st.displayDebug, "안경: 576×288 · blocked: owned-by-other")

  fake.answer(fake.session.display.render, async () => ({
    status: "displayed",
    degraded: true,
    dropped: ["board"],
  }))
  st = (await fake.request("rerender", {})) as AppState
  const diag = st.displayDiag as DisplayDiagnostics
  assert.equal(diag.status, "displayed")
  assert.equal(diag.degraded, true)
  assert.deepEqual(diag.dropped, ["board"])
  assert.equal(st.displayDebug, "안경: 576×288 · displayed · degraded · dropped(board)")

  fake.answer(fake.session.display.render, async () => ({status: "displayed"}))
  st = (await fake.request("rerender", {})) as AppState
  assert.equal(st.displayDebug, "안경: 576×288 · displayed")

  // UI gets the same state over the "state" channel.
  fake.open()
  await fake.settled(20)
  const pushed = fake.last("state") as AppState | undefined
  assert.ok(pushed, "state pushed to UI on open")
  assert.equal(pushed?.displayDebug, "안경: 576×288 · displayed")

  // 11) Dictation UI RPC: edit, copy, share, delete, paging, clear.
  const note0 = st.notes[0] as {id: string; text: string}
  st = (await fake.request("updateNote", {id: note0.id, text: "  여성일 3745  1624 "})) as AppState
  assert.equal(st.notes[0]?.text, "여성일 3745 1624", "edit trims/collapses spaces")

  const copied = (await fake.request("copyNotes", {})) as {ok: boolean; error?: string}
  assert.equal(copied.ok, true, "copyNotes ok")
  const clipCall = fake.calls.filter((c) => c.api === "system.copyToClipboard").pop()
  assert.ok(clipCall, "system.copyToClipboard called")
  assert.equal(clipCall?.args[0], st.notes.map((n) => n.text).join("\n"), "clipboard text = notes joined by newline")

  const shared = (await fake.request("shareNotes", {title: "현장 받아쓰기"})) as {ok: boolean; error?: string}
  assert.equal(shared.ok, true, "shareNotes ok")
  const shareCall = fake.calls.filter((c) => c.api === "system.share").pop()
  assert.ok(shareCall, "system.share called")
  assert.deepEqual(shareCall?.args[0], {
    text: st.notes.map((n) => n.text).join("\n"),
    title: "현장 받아쓰기",
  })

  const beforeRemove = st.notes.length
  const note1 = st.notes[1] as {id: string}
  st = (await fake.request("removeNote", {id: note1.id})) as AppState
  assert.equal(st.notes.length, beforeRemove - 1)
  st = (await fake.request("setNotesPage", {page: 5})) as AppState
  assert.equal(st.notesPage, st.notesPages - 1, "setNotesPage clamps to the last window")
  st = (await fake.request("setNotesPage", {page: 0})) as AppState
  assert.equal(st.notesPage, 0)

  // Clearing the checklist keeps the dictated lines on the glasses.
  st = (await fake.request("clearAll", {})) as AppState
  assert.equal(st.items.length, 0)
  assert.equal(st.notes.length, beforeRemove - 1)
  lines = board(fake).lines
  assert.equal(lines[0], `✎ ${beforeRemove - 1} · 🎙전체`, "notes-only: count + mic (one page, no indicator)")
  assert.equal(lines.length, 7, "header + 6 notes = 7 rows → one screen")
  assert.equal(st.scroll?.overflow, false)
  assert.equal(st.scroll?.rows, beforeRemove - 1, "6 notes = 6 rows fit one screen")
  assert.equal(st.scroll?.window, 1, "clearAll resets the scroll window")

  // Persistence: state is in session.storage (no mode field any more).
  const saved = JSON.parse(fake.storage.get("pickleG2.state.v1") as string) as AppState
  assert.ok(Array.isArray(saved.notes), "notes saved in storage")
  assert.equal((saved as unknown as {mode?: string}).mode, undefined, "mode removed in v1.0.4")
  assert.equal(saved.settings.dictateFilter, "all", "dictateFilter saved in storage")
  assert.equal(saved.settings.dictateEnabled, true, "dictateEnabled saved in storage")

  // 12) v1.0.5 — dictation signal filters (trigger / smart / all) + 받아쓰기 ON/OFF.
  st = (await fake.request("clearAll", {})) as AppState
  st = (await fake.request("clearNotes", {})) as AppState
  const filterList = ["0612 수정", "0231 낭종", "0455 감정", "3745 낭종", "3746 검진", "0111 추가"].join("\n")
  st = (await fake.request("setText", {text: filterList, title: "여성일"})) as AppState
  assert.equal(st.items.length, 6)
  st = (await fake.request("setSettings", {settings: {...st.settings, dictateEnabled: true, dictateFilter: "trigger"}})) as AppState
  assert.equal(st.settings.dictateFilter, "trigger")
  assert.equal(st.settings.dictateEnabled, true)
  assert.match(board(fake).lines[0], /🎙대기$/, "header badge shows 대기 (trigger)")

  // trigger: chit-chat and bare field lines are IGNORED (no note, no auto-check).
  await hear(fake, "오늘 날씨 진짜 좋다")
  await hear(fake, "3745 1624")
  await hear(fake, "9104 임신")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 0, "trigger: speech without a wake word is ignored")
  assert.equal(st.items[3]?.done, false, "trigger: ignored speech does not auto-check")

  // trigger: 기록 / 메모 / 피클 start a line; wake word + punctuation are stripped.
  await hear(fake, "기록 3745 1624")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 1)
  assert.equal(st.notes[0]?.text, "3745 1624", "기록 wake word stripped")
  assert.equal(st.items[3]?.done, true, "trigger line auto-checks the checklist number")

  await hear(fake, "메모, 9104 임신")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 2)
  assert.equal(st.notes[1]?.text, "9104 임신", "메모, wake word + comma stripped")

  await hear(fake, "기록: 4496 1646 sf")
  st = await stateOf(fake)
  assert.equal(st.notes[2]?.text, "4496 1646 sf", "기록: wake word + colon stripped")

  await hear(fake, "피클 1234 공태")
  st = await stateOf(fake)
  assert.equal(st.notes[3]?.text, "1234 공태", "피클 wake word stripped")

  // Wake word alone stores nothing.
  await hear(fake, "기록")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 4, "bare wake word stores nothing")

  // trigger: checklist 완료/취소 works WITHOUT a wake word; only 완료 leaves a note.
  await hear(fake, "0455 완료")
  st = await stateOf(fake)
  assert.equal(st.items[2]?.done, true, "trigger: 완료 checks without a wake word")
  assert.equal(st.notes.length, 5, "완료 leaves one note")
  assert.equal(st.notes[4]?.text, "0455 완료")
  await hear(fake, "0455 취소")
  st = await stateOf(fake)
  assert.equal(st.items[2]?.done, false, "trigger: 취소 unchecks without a wake word")
  assert.equal(st.notes.length, 5, "취소 never stored")
  await hear(fake, "3746 체크")
  st = await stateOf(fake)
  assert.equal(st.items[4]?.done, true, "trigger: 체크 checks without a wake word")
  assert.equal(st.notes.length, 6)

  // Control commands still work in trigger mode and are never stored.
  await hear(fake, "방금 삭제")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 5, "방금 삭제 works in trigger mode")
  await hear(fake, "화면 숨겨")
  st = await stateOf(fake)
  assert.equal(st.visible, false, "화면 숨겨 works in trigger mode")
  await hear(fake, "화면 켜")
  st = await stateOf(fake)
  assert.equal(st.visible, true, "화면 켜 works in trigger mode")
  assert.equal(st.notes.length, 5, "control commands not stored")

  // 받아쓰기 꺼 / 켜 — any filter, never stored, header badge changes.
  await hear(fake, "받아쓰기 꺼")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, false, "받아쓰기 꺼 → dictation off")
  assert.equal(st.notes.length, 5, "받아쓰기 꺼 not stored")
  assert.match(board(fake).lines[0], /🎙꺼짐$/, "header badge shows 꺼짐")

  await hear(fake, "기록 3745 1624")
  await hear(fake, "9104 임신")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 5, "dictation off → no notes")
  await hear(fake, "0111 완료")
  st = await stateOf(fake)
  assert.equal(st.items[5]?.done, true, "checklist command still works when dictation is off")
  assert.equal(st.notes.length, 5, "no completion note while dictation is off")

  await hear(fake, "받아쓰기 켜")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, true, "받아쓰기 켜 → dictation on")
  assert.equal(st.notes.length, 5, "받아쓰기 켜 not stored")
  assert.match(board(fake).lines[0], /🎙대기$/, "header badge back to 대기 (trigger)")

  await hear(fake, "마이크 꺼")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, false, "마이크 꺼 → dictation off")
  assert.match(board(fake).lines[0], /🎙꺼짐$/)
  await hear(fake, "마이크 켜")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, true, "마이크 켜 → dictation on")
  assert.match(board(fake).lines[0], /🎙대기$/)

  // smart: only 3–4 digit numbers or farm keywords get through.
  st = (await fake.request("clearNotes", {})) as AppState
  st = (await fake.request("setSettings", {settings: {...st.settings, dictateEnabled: true, dictateFilter: "smart"}})) as AppState
  assert.match(board(fake).lines[0], /🎙자동$/, "header badge shows 자동 (smart)")

  await hear(fake, "안녕 오늘 점심 뭐 먹지")
  await hear(fake, "그냥 잡담이야")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 0, "smart: chit-chat ignored")
  assert.equal(st.items[1]?.done, false, "smart: ignored speech does not touch the checklist")

  await hear(fake, "0231")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 1, "smart: a 3–4 digit cow number passes")
  assert.equal(st.notes[0]?.text, "0231")
  assert.equal(st.items[1]?.done, true, "smart: number line auto-checks the checklist item")

  const smartLines = ["9104 임신", "4496 1646 sf", "1234 공태 피지", "9010 무발정", "9020 재감정", "9021 치료", "9022 f"]
  for (const line of smartLines) await hear(fake, line)
  st = await stateOf(fake)
  assert.deepEqual(
    st.notes.map((n) => n.text),
    ["0231", ...smartLines],
    "smart: numbers + farm keywords pass",
  )

  await hear(fake, "에프")
  await hear(fake, "수정 있었어")
  st = await stateOf(fake)
  assert.equal(st.notes[st.notes.length - 2]?.text, "에프", "smart: 에프 → f alias passes")
  assert.equal(st.notes[st.notes.length - 1]?.text, "수정 있었어", "smart: farm keyword without a number passes")
  const smartCount = st.notes.length
  await hear(fake, "배고프다")
  await hear(fake, "화면")
  st = await stateOf(fake)
  assert.equal(st.notes.length, smartCount, "smart: more chit-chat ignored")

  // smart: checklist 완료 still works without a number/keyword and leaves a note.
  await hear(fake, "0612 완료")
  st = await stateOf(fake)
  assert.equal(st.items[0]?.done, true)
  assert.equal(st.notes.length, smartCount + 1)
  assert.equal(st.notes[st.notes.length - 1]?.text, "0612 완료")

  // all: every utterance is stored again.
  st = (await fake.request("setSettings", {settings: {...st.settings, dictateEnabled: true, dictateFilter: "all"}})) as AppState
  assert.match(board(fake).lines[0], /🎙전체$/, "header badge shows 전체 (all)")
  const beforeAll = st.notes.length
  await hear(fake, "오늘 점심은 국밥이다")
  st = await stateOf(fake)
  assert.equal(st.notes.length, beforeAll + 1, "all: every utterance is stored")
  assert.equal(st.notes[st.notes.length - 1]?.text, "오늘 점심은 국밥이다")

  // all + 받아쓰기 꺼 → nothing stored; on again → stored.
  await hear(fake, "받아쓰기 꺼")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, false)
  const offCount = st.notes.length
  await hear(fake, "오늘 점심은 김밥이다")
  st = await stateOf(fake)
  assert.equal(st.notes.length, offCount, "all + 받아쓰기 꺼 → no note")
  await hear(fake, "받아쓰기 켜")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, true)
  await hear(fake, "오늘 점심은 라면이다")
  st = await stateOf(fake)
  assert.equal(st.notes.length, offCount + 1, "받아쓰기 켜 → all records again")

  // An unknown filter value from settings falls back to the default (trigger).
  st = (await fake.request("setSettings", {
    settings: {...st.settings, dictateFilter: "bogus" as unknown as AppState["settings"]["dictateFilter"]},
  })) as AppState
  assert.equal(st.settings.dictateFilter, "trigger", "invalid dictateFilter → trigger")
  assert.match(board(fake).lines[0], /🎙대기$/)

  const saved2 = JSON.parse(fake.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(saved2.settings.dictateFilter, "trigger")
  assert.equal(saved2.settings.dictateEnabled, true)

  // Unit checks for the shared filter helper.
  assert.equal(filterDictation("기록 3745 1624", "trigger"), "3745 1624")
  assert.equal(filterDictation("메모, 9104 임신", "trigger"), "9104 임신")
  assert.equal(filterDictation("피클: 4496 1646 sf", "trigger"), "4496 1646 sf")
  assert.equal(filterDictation("3745 1624", "trigger"), null, "trigger blocks a line without a wake word")
  assert.equal(filterDictation("기록", "trigger"), null, "wake word alone → nothing")
  assert.equal(filterDictation("3 7 4 5", "smart"), "3745", "smart joins spaced digits and passes the number")
  assert.equal(filterDictation("9104 임신", "smart"), "9104 임신")
  assert.equal(filterDictation("f", "smart"), "f")
  assert.equal(filterDictation("오늘 점심 뭐 먹지", "smart"), null)
  assert.equal(filterDictation("그냥 잡담", "all"), "그냥 잡담")

  // 13) v1.0.6 — end-of-visit voice controls: "피클로 보내" (shareNotes) and
  //     "새로 시작" / "화면 비워" (clearBoard). Both are control commands:
  //     always on (any filter, dictation ON or OFF) and never stored as notes.
  st = (await fake.request("clearAll", {})) as AppState
  st = (await fake.request("clearNotes", {})) as AppState
  const endList = ["0612 수정", "0231 낭종", "0455 감정", "3745 낭종"].join("\n")
  st = (await fake.request("setText", {text: endList, title: "여성일"})) as AppState
  assert.equal(st.items.length, 4)
  st = (await fake.request("setSettings", {
    settings: {...st.settings, dictateEnabled: true, dictateFilter: "trigger"},
  })) as AppState
  await hear(fake, "기록 3745 1624")
  await hear(fake, "메모, 4496 1646 sf")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 2, "setup: 2 dictated notes (trigger filter)")

  // "피클로 보내" → clipboard copy, then phone share sheet; notes are kept.
  let copyCount = fake.calls.filter((c) => c.api === "system.copyToClipboard").length
  let shareCount = fake.calls.filter((c) => c.api === "system.share").length
  let rendersBefore2 = renderCalls(fake).length
  await hear(fake, "피클로 보내")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 2, "피클로 보내 is not stored and keeps the notes")
  assert.equal(st.notes[1]?.text, "4496 1646 sf")
  assert.equal(st.items.length, 4, "피클로 보내 leaves the checklist")
  const copyCalls = fake.calls.filter((c) => c.api === "system.copyToClipboard")
  assert.equal(copyCalls.length, copyCount + 1, "피클로 보내 → system.copyToClipboard called")
  assert.equal(
    copyCalls[copyCalls.length - 1]?.args[0],
    "[여성일]\n3745 1624\n4496 1646 sf",
    "clipboard text = [체크리스트 제목] + memo lines",
  )
  const shareCalls = fake.calls.filter((c) => c.api === "system.share")
  assert.equal(shareCalls.length, shareCount + 1, "피클로 보내 → system.share called")
  assert.deepEqual(shareCalls[shareCalls.length - 1]?.args[0], {
    text: "[여성일]\n3745 1624\n4496 1646 sf",
    title: "현장 받아쓰기",
  })
  assert.match(st.lastVoice || "", /피클로 보냄/, "lastVoice reports the share")
  assert.equal(renderCalls(fake).length, rendersBefore2, "share does not redraw the board")

  // "메모 보내" carries the wake word 메모 — still a command, never a note "보내".
  copyCount = fake.calls.filter((c) => c.api === "system.copyToClipboard").length
  shareCount = fake.calls.filter((c) => c.api === "system.share").length
  await hear(fake, "메모 보내")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 2, "메모 보내 not stored")
  assert.equal(st.notes.some((n) => n.text.indexOf("보내") !== -1), false, "no '보내' note line")
  assert.equal(fake.calls.filter((c) => c.api === "system.copyToClipboard").length, copyCount + 1)
  assert.equal(fake.calls.filter((c) => c.api === "system.share").length, shareCount + 1)

  // "공유해" works with dictation OFF too; no title → plain memo lines.
  st = (await fake.request("clearAll", {})) as AppState
  st = (await fake.request("clearNotes", {})) as AppState
  assert.equal(st.title, "", "clearAll leaves no title")
  await hear(fake, "기록 9104 임신")
  await hear(fake, "받아쓰기 꺼")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 1)
  assert.equal(st.settings.dictateEnabled, false)
  copyCount = fake.calls.filter((c) => c.api === "system.copyToClipboard").length
  shareCount = fake.calls.filter((c) => c.api === "system.share").length
  await hear(fake, "공유해")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 1, "공유해 works with dictation off and is not stored")
  const plainCopy = fake.calls.filter((c) => c.api === "system.copyToClipboard")
  assert.equal(plainCopy.length, copyCount + 1, "공유해 → copyToClipboard")
  assert.equal(plainCopy[plainCopy.length - 1]?.args[0], "9104 임신", "no title → plain memo lines")
  assert.equal(fake.calls.filter((c) => c.api === "system.share").length, shareCount + 1, "공유해 → share")

  // Share with nothing to send → message only, no copy/share call.
  st = (await fake.request("clearNotes", {})) as AppState
  copyCount = fake.calls.filter((c) => c.api === "system.copyToClipboard").length
  shareCount = fake.calls.filter((c) => c.api === "system.share").length
  await hear(fake, "피클로 보내")
  st = await stateOf(fake)
  assert.equal(st.lastVoice, "보낼 메모가 없습니다", "empty → '보낼 메모가 없습니다'")
  assert.equal(fake.calls.filter((c) => c.api === "system.copyToClipboard").length, copyCount, "no copy when empty")
  assert.equal(fake.calls.filter((c) => c.api === "system.share").length, shareCount, "no share when empty")
  assert.equal(st.notes.length, 0)
  await hear(fake, "받아쓰기 켜")

  // "새로 시작" → checklist + notes wiped, 2s "✓ 화면 비움 · 새로 시작" banner.
  st = (await fake.request("setText", {text: endList, title: "여성일"})) as AppState
  st = (await fake.request("setSettings", {
    settings: {...st.settings, dictateEnabled: true, dictateFilter: "trigger"},
  })) as AppState
  await hear(fake, "기록 3745 1624")
  await hear(fake, "기록 9104 임신")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 2)
  assert.equal(st.items.length, 4)
  rendersBefore2 = renderCalls(fake).length
  await hear(fake, "새로 시작")
  st = await stateOf(fake)
  assert.equal(st.items.length, 0, "새로 시작 clears the checklist")
  assert.equal(st.title, "", "새로 시작 clears the title")
  assert.equal(st.sourceId, null, "새로 시작 clears sourceId")
  assert.equal(st.notes.length, 0, "새로 시작 clears the dictated notes")
  assert.equal(st.page, 0)
  assert.equal(st.notesPage, 0)
  assert.equal(st.lastVoice, "새로 시작 (화면 비움)")
  assert.equal(st.notes.some((n) => n.text.indexOf("새로 시작") !== -1), false, "새로 시작 not stored")
  assert.equal(renderCalls(fake).length, rendersBefore2 + 1, "새로 시작 renders just the banner")
  let clearArgs = renderCalls(fake)[renderCalls(fake).length - 1]
  let clearFrame = clearArgs[0] as Frame
  assert.equal(clearFrame.length, 1, "banner is one element")
  assert.equal(clearFrame[0]?.id, "board")
  assert.equal(clearFrame[0]?.text, "✓ 화면 비움 · 새로 시작", "clear banner text on the glasses")
  assert.equal((clearArgs[1] as {durationMs?: number} | undefined)?.durationMs, 2000, "banner auto-clears after 2s")
  const savedClear = JSON.parse(fake.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(savedClear.items.length, 0, "cleared checklist saved in storage")
  assert.equal(savedClear.notes.length, 0, "cleared notes saved in storage")

  // "화면 비워" / "전체 삭제" / "초기화" — same clear, also with dictation OFF.
  st = (await fake.request("setText", {text: endList, title: "여성일"})) as AppState
  await hear(fake, "기록 9104 임신")
  await hear(fake, "받아쓰기 꺼")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 1)
  assert.equal(st.settings.dictateEnabled, false)
  await hear(fake, "화면 비워")
  st = await stateOf(fake)
  assert.equal(st.items.length, 0, "화면 비워 clears the checklist with dictation off")
  assert.equal(st.notes.length, 0, "화면 비워 clears notes with dictation off")
  assert.equal(st.lastVoice, "새로 시작 (화면 비움)")
  clearArgs = renderCalls(fake)[renderCalls(fake).length - 1]
  clearFrame = clearArgs[0] as Frame
  assert.equal(clearFrame[0]?.text, "✓ 화면 비움 · 새로 시작")
  assert.equal((clearArgs[1] as {durationMs?: number} | undefined)?.durationMs, 2000)

  st = (await fake.request("setText", {text: endList, title: "여성일"})) as AppState
  await hear(fake, "전체 삭제")
  st = await stateOf(fake)
  assert.equal(st.items.length, 0, "전체 삭제 clears the checklist")
  st = (await fake.request("setText", {text: endList, title: "여성일"})) as AppState
  await hear(fake, "초기화")
  st = await stateOf(fake)
  assert.equal(st.items.length, 0, "초기화 clears the checklist")
  assert.equal(st.notes.length, 0)
  await hear(fake, "받아쓰기 켜")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, true, "dictation back on for the next run")

  // 14) v1.1.0 — 개체 이력 음성 조회 & 안경 디스플레이 (cowDb는 session.storage에만 저장)
  const d0 = new Date()
  d0.setHours(12, 0, 0, 0)
  const isoDaysAgo = (n: number): string => {
    const d = new Date(d0.getTime())
    d.setDate(d.getDate() - n)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
  }
  const mmdd = (iso: string): string => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`
  const today = todayISO()
  assert.equal(today, isoDaysAgo(0), "todayISO matches the local date")

  const dbDoc = {
    updatedAt: "2026-12-26T19:15:00+09:00",
    cows: [
      {id: "test_a_3157", f: "가람목장", n: "3157", full: "1101 3157 1", ai: isoDaysAgo(0), r: 11, p: "수정완료", k: "9001", m: "A동"},
      {id: "test_b_3157", f: "나래목장", n: "3157", full: "2202 3157 2", ai: isoDaysAgo(30), r: 1, p: "재확인", k: "9002", m: "B동"},
      {id: "test_c_4496", f: "다솜목장", n: "4496", full: "3303 4496 3", ai: isoDaysAgo(0), r: 2, p: "수정완료", k: "9003", m: "메모 ab"},
      {id: "test_d_1234", f: "라온목장", n: "1234", full: "4404 1234 4", ai: isoDaysAgo(10), r: 2, p: "임신", k: "9004", m: ""},
      {id: "test_e_1234", f: "마루목장", n: "1234", full: "5505 1234 5", ai: isoDaysAgo(400), r: 5, p: "임신", k: "9005", m: "C동"},
      {id: "test_f_1234", f: "바다목장", n: "1234", full: "6606 1234 6", ai: "", r: 0, p: "수정대기", k: "", m: "D동"},
    ],
  }

  // 초기: DB 없음 · 단독 4자리 조회 기본 켜짐
  assert.equal(st.cowDb ?? null, null, "no cow DB loaded initially")
  assert.equal(st.settings.cowBareLookup, true, "v1.1.0: bare-number history lookup defaults on")

  // DB 없이 조회 → "이력 DB 없음 · 폰에서 파일 불러오기"
  await hear(fake, "조회 3157")
  st = await stateOf(fake)
  assert.ok(st.history, "lookup without a DB still opens the history overlay")
  assert.equal(st.history?.noDb, true)
  let ft = frameText(fake)
  assert.deepEqual(
    ft.lines,
    ["🐂 3157 · 이력", "🐂 3157 · 이력 DB 없음", "폰에서 파일 불러오기"],
    "no-DB message on the glasses (history header + wrapped rows)",
  )
  assert.equal(ft.maxLines, 3)
  assert.match(st.lastVoice || "", /이력 DB 없음/, "lastVoice reports the missing DB")
  assert.equal(st.notes.length, 0, "a lookup never adds a dictated note")
  assert.equal(st.items.length, 0, "a lookup leaves the checklist alone")

  // "닫아" → 보드로 복귀 (보드는 비어 있어 clear frame)
  await hear(fake, "닫아")
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, '"닫아" closes the history view')
  assert.deepEqual(lastFrame(fake), [], "back to the empty board")

  // 잘못된 DB → 오류만 남기고 DB 없음 유지
  let stErr = (await fake.request("loadCowDb", {text: "{요"})) as AppState
  assert.equal(stErr.cowDbError, "JSON 형식이 아닙니다", "invalid JSON rejected")
  assert.equal(stErr.cowDb ?? null, null)
  stErr = (await fake.request("loadCowDb", {text: '{"cows":[]}'})) as AppState
  assert.equal(stErr.cowDbError, "불러올 개체가 없습니다", "empty cow list rejected")

  // DB 불러오기 → state 요약 + session.storage에만 저장
  st = (await fake.request("loadCowDb", {text: JSON.stringify(dbDoc)})) as AppState
  assert.equal(st.cowDb?.count, 6, "cow DB count")
  assert.equal(st.cowDb?.updatedAt, "2026-12-26T19:15:00+09:00", "cow DB updatedAt surfaced to the UI")
  assert.equal(st.cowDbError, undefined, "load error cleared on success")
  assert.ok(
    String(fake.storage.get("pickleG2.cowDb.v1") || "").indexOf("test_a_3157") !== -1,
    "cow DB lives in session.storage only",
  )

  // 체크리스트에 있는 번호의 단독 발화는 이력 조회가 아니다 (기존 받아쓰기 흐름 유지)
  st = (await fake.request("setText", {text: "3157 수정\n0612 수정\n0455 감정", title: "가람목장"})) as AppState
  assert.equal(st.items.length, 3)
  await hear(fake, "3157")
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, "bare number on the checklist is not a lookup")
  assert.equal(st.notes.length, 0, "trigger filter still blocks a bare number")

  // "조회 3157" → 같은 번호 2건 = 다중 매칭(각 2줄 요약)
  await hear(fake, "조회 3157")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 2, "2 cows share the number 3157")
  assert.equal(st.history?.matches.length, 2)
  ft = frameText(fake)
  assert.deepEqual(
    ft.lines,
    [
      "🐂 3157 · 이력",
      "🐂 3157 · 2건 · 탭=복귀",
      `가람목장 3157 · ${mmdd(isoDaysAgo(0))}(0일) 11차`,
      "KPN 9001 · 수정완료 · A동",
      `나래목장 3157 · ${mmdd(isoDaysAgo(30))}(30일) 1차`,
      "KPN 9002 · 재확인 · B동",
    ],
    "v1.3.0: multi-match — 6 rows fit one 7-row screen (no scroll)",
  )
  assert.equal(ft.maxLines, 6)
  assert.equal(st.scroll?.kind, "history", "phone preview knows the history overlay is showing")
  assert.equal(st.scroll?.overflow, false, "6 history rows fit the 6-body-row screen")
  st = (await fake.request("scrollStep", {delta: 1})) as AppState
  assert.equal(st.scroll?.window, 1, "nothing to scroll → stays on window 1")
  assert.equal(frameText(fake).lines[5], "KPN 9002 · 재확인 · B동", "the last history row is on screen already")
  assert.match(st.lastVoice || "", /2건/)
  assert.equal(st.notes.length, 0)
  assert.equal(st.items[0]?.done, false, "lookup does not touch the checklist")

  // "체크리스트" → 받아쓰기 OFF가 아니라 이력 닫기 + 보드 복귀
  await hear(fake, "체크리스트")
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, '"체크리스트" closes the history view')
  assert.equal(st.settings.dictateEnabled, true, '"체크리스트" in the history view does not turn dictation off')
  assert.equal(board(fake).lines[0], "가람목장 · ✓ 0/3 · ✎ 0 · 🎙대기", "checklist board back on the glasses (title now fits)")

  // "이력 3157" + 안경 한 번 탭 → 닫기 (항목 체크 금지)
  await hear(fake, "이력 3157")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 2, '"이력 3157" → lookup')
  fake.emit(fake.session.input.onTouch, {kind: "single_tap"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, "single tap closes the history view")
  assert.equal(st.items[0]?.done, false, "single tap while viewing history does not check an item")
  assert.equal(board(fake).lines[0], "가람목장 · ✓ 0/3 · ✎ 0 · 🎙대기")

  // 1건 매칭 — "다솜목장 4496"(농장명) → 상세 4줄 + 탭 안내
  await hear(fake, "다솜목장 4496")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 1, "farm name narrows the lookup")
  assert.equal(st.history?.farm, "다솜목장")
  ft = frameText(fake)
  assert.deepEqual(
    ft.lines,
    [
      "🐂 4496 · 다솜목장 · 이력",
      "🐂 4496 · 다솜목장 (3303-4496-3)",
      `수정: ${isoDaysAgo(0)} (0일) · 2차`,
      "KPN: 9003 · 감정: 수정완료",
      "특이: 메모 ab",
      "(탭 = 목록 복귀)",
    ],
    "v1.3.0: single match detail — 5 detail rows + close hint all fit one screen",
  )
  assert.equal(ft.maxLines, 6)
  st = (await fake.request("scrollStep", {delta: 1})) as AppState
  assert.equal(st.scroll?.window, 1, "no scrolling needed on a 6-row history view")
  assert.equal(frameText(fake).lines[5], "(탭 = 목록 복귀)", "close hint is visible right away")
  await hear(fake, "복귀")
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, '"복귀" closes the history view')

  // "4496번" · "소 4496" · "4496 조회" 도 같은 조회
  await hear(fake, "4496번")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 1, '"4496번" → lookup')
  await hear(fake, "목록")
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, '"목록" closes the history view')
  await hear(fake, "소 4496")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 1, '"소 4496" → lookup')
  await hear(fake, "닫아")
  await hear(fake, "4496 조회")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 1, '"4496 조회" → lookup')
  await hear(fake, "닫아")

  // 미매칭 → "등록된 개체 없음"
  await hear(fake, "3745 조회")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 0)
  ft = frameText(fake)
  assert.deepEqual(
    ft.lines,
    ["🐂 3745 · 이력", "🐂 3745 · 등록된 개체 없음", "(탭 = 목록 복귀)"],
    "no-match message",
  )
  assert.match(st.lastVoice || "", /등록된 개체 없음/)
  await hear(fake, "닫아")

  // 이력 화면에서 다른 명령(3157 완료) → 화면을 닫고 보드에서 그대로 처리
  await hear(fake, "이력 4496")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 1)
  await hear(fake, "3157 완료")
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, "other commands close the overlay and run on the board")
  assert.equal(st.items[0]?.done, true, "3157 완료 checks the checklist item after closing")
  assert.equal(st.notes.length, 1)
  assert.equal(st.notes[0]?.text, "3157 완료")

  // DB가 있고 체크리스트에 없는 번호면 단독 4자리도 조회 (메모로 쌓이지 않음)
  await hear(fake, "4496")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 1, "bare 4-digit not on the checklist → lookup")
  assert.equal(st.notes.length, 1, "bare lookup is not stored as a note")
  await hear(fake, "닫아")

  // 농장명 + 번호 → 그 농장으로 좁힘 (나래목장 3157 = 1건)
  await hear(fake, "나래목장 3157")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 1)
  assert.equal(st.history?.matches[0]?.f, "나래목장")
  assert.equal(frameText(fake).lines[1], "🐂 3157 · 나래목장 (2202-3157-2)", "farm-narrowed lookup")
  await hear(fake, "닫아")

  // 3건 매칭 — 헤더 + 각 2줄 = 7줄
  await hear(fake, "1234")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 3, "3 cows share the number 1234")
  ft = frameText(fake)
  assert.deepEqual(
    ft.lines,
    [
      "🐂 1234 · 이력 [1/2]",
      "🐂 1234 · 3건 · 탭=복귀",
      `라온목장 1234 · ${mmdd(isoDaysAgo(10))}(10일) 2차`,
      "KPN 9004 · 임신",
      `마루목장 1234 · ${mmdd(isoDaysAgo(400))}(400일) 5차`,
      "KPN 9005 · 임신 · C동",
      "바다목장 1234 · -",
    ],
    "v1.3.0: 3 matches = 7 rows → [1/2] + 6-row window (the last row scrolls in)",
  )
  assert.equal(ft.maxLines, 7)
  assert.equal((await stateOf(fake)).scroll?.windows, 2, "7 history rows / 6-body-row window = 2 windows")
  await hear(fake, "닫아")

  // 단독 발화 조회 끄기 설정 — 명시적 조회(조회 4496)는 계속 동작
  st = (await fake.request("setSettings", {settings: {...st.settings, cowBareLookup: false}})) as AppState
  assert.equal(st.settings.cowBareLookup, false)
  await hear(fake, "4496")
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, "bare lookup off → bare number is not a lookup")
  assert.equal(st.notes.length, 1, "trigger filter ignores the bare number either way")
  await hear(fake, "조회 4496")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 1, "explicit lookup still works with bare lookup off")
  await hear(fake, "닫아")
  st = (await fake.request("setSettings", {settings: {...st.settings, cowBareLookup: true}})) as AppState

  // UI RPC — 폰 검색창(lookupCow) · 이력 닫기(closeHistory)
  st = (await fake.request("lookupCow", {query: "다솜목장 4496"})) as AppState
  assert.equal(st.history?.total, 1)
  assert.equal(st.history?.farm, "다솜목장")
  st = (await fake.request("closeHistory", {})) as AppState
  assert.equal(st.history ?? null, null, "closeHistory RPC closes the overlay")
  st = (await fake.request("lookupCow", {query: "아무거나"})) as AppState
  assert.equal(st.cowDbError, "4자리 개체번호를 입력하세요")

  // DB 비우기 → storage에서 삭제, 이후 조회는 no-DB 메시지
  st = (await fake.request("clearCowDb", {})) as AppState
  assert.equal(st.cowDb ?? null, null, "clearCowDb removes the DB")
  assert.equal(fake.storage.has("pickleG2.cowDb.v1"), false, "cow DB key removed from storage")
  await hear(fake, "조회 3157")
  st = await stateOf(fake)
  assert.equal(st.history?.noDb, true)
  assert.deepEqual(frameText(fake).lines, ["🐂 3157 · 이력", "🐂 3157 · 이력 DB 없음", "폰에서 파일 불러오기"])
  await hear(fake, "닫아")
  await hear(fake, "4496")
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, "bare number with no DB is not a lookup")

  // 단위 확인 — parseCowDb · searchCows · parseCowLookup · isHistoryClose
  assert.equal(parseCowDb("").ok, false)
  assert.equal(parseCowDb("[]").ok, false, "empty list rejected")
  const pd = parseCowDb(JSON.stringify(dbDoc))
  assert.equal(pd.ok, true)
  if (pd.ok) {
    assert.equal(pd.db.cows.length, 6)
    assert.equal(searchCows(pd.db, "3157").total, 2)
    assert.equal(searchCows(pd.db, "3157", "나래목장").total, 1)
    assert.equal(searchCows(pd.db, "3157", "없는농장").total, 0)
    assert.equal(searchCows(pd.db, "9999").total, 0)
  }
  assert.deepEqual(parseCowLookup("조회 3745"), {number: "3745", farm: null, explicit: true})
  assert.deepEqual(parseCowLookup("3745 조회"), {number: "3745", farm: null, explicit: true})
  assert.deepEqual(parseCowLookup("이력 3745"), {number: "3745", farm: null, explicit: true})
  assert.deepEqual(parseCowLookup("3745 이력"), {number: "3745", farm: null, explicit: true})
  assert.deepEqual(parseCowLookup("3745번"), {number: "3745", farm: null, explicit: true})
  assert.deepEqual(parseCowLookup("소 3745"), {number: "3745", farm: null, explicit: true})
  assert.deepEqual(parseCowLookup("삼칠사오 조회"), {number: "3745", farm: null, explicit: true})
  assert.deepEqual(parseCowLookup("다솜목장 4496", ["다솜목장", "가람목장"]), {number: "4496", farm: "다솜목장", explicit: true})
  assert.deepEqual(parseCowLookup("3745"), {number: "3745", farm: null, explicit: false})
  assert.equal(parseCowLookup("3745 완료"), null, "a check command is not a lookup")
  assert.equal(parseCowLookup("기록 3745 1624"), null, "dictation with a wake word is not a lookup")
  assert.equal(parseCowLookup("3745 1624"), null, "two numbers in a dictation line are not a lookup")
  assert.equal(isHistoryClose("닫아"), true)
  assert.equal(isHistoryClose("목록"), true)
  assert.equal(isHistoryClose("체크리스트"), true)
  assert.equal(isHistoryClose("복귀"), true)
  assert.equal(isHistoryClose("3745"), false, "a number does not close the history view")

  // 개체 DB는 session.storage에만 저장 — 앱을 다시 시작하면 storage에서 다시 읽는다.
  const fake2 = fakeSession<Channels>({storage: {["pickleG2.cowDb.v1"]: JSON.stringify(dbDoc)}})
  fake2.connect(true, "Even Realities G2")
  await startMiniapp(fake2.session)
  await fake2.settled(20)
  const st2 = (await fake2.request("getState", {})) as AppState
  assert.equal(st2.cowDb?.count, 6, "cow DB survives a restart via session.storage")
  assert.equal(st2.history ?? null, null, "history overlay is not persisted")

  // 15) v1.2.0 — 안경 자동 스크롤 · 📄 긴 글/피클 답변 · 음성 스크롤 제어
  const f2 = fake2
  setCapabilities(f2, G2_CAPS)
  await f2.settled(20)

  // Shared engine units
  assert.equal(wrapText("가나다라마바사아자차카타파하가나다라마바사아자차카타파하", LINE_MAX_UNITS).length, 2, "over-long Korean word (28자 = 56 units) splits into 2 rows at 54 units")
  assert.deepEqual(
    wrapText("hello world hello world hello world", 20),
    ["hello world hello", "world hello world"],
    "English word-wrap keeps whole words on each row",
  )
  assert.deepEqual(wrapText("", 20), [], "empty text → no rows")
  assert.deepEqual(scrollInfoFor(4, 4, 0), {row: 0, rows: 4, viewport: 4, windows: 1, window: 1, overflow: false}, "4 rows fit → no scrolling")
  assert.deepEqual(scrollInfoFor(6, 4, 1), {row: 1, rows: 6, viewport: 4, windows: 3, window: 2, overflow: true}, "6 rows / 4-row window = 3 windows")
  assert.equal(scrollInfoFor(6, 4, 99).row, 2, "row clamps to the last window")

  // Voice phrase units
  assert.equal(matchDictationCommand("스크롤 멈춰"), "scrollOff")
  assert.equal(matchDictationCommand("스크롤 멈춰줘"), "scrollOff")
  assert.equal(matchDictationCommand("스크롤 켜"), "scrollOn")
  assert.equal(matchDictationCommand("다음"), "scrollNext")
  assert.equal(matchDictationCommand("다시 처음"), "scrollTop")
  assert.equal(matchDictationCommand("처음으로"), "scrollTop")
  assert.equal(matchDictationCommand("다음 페이지"), "nextPage", "page command still wins over bare 다음")
  assert.equal(isScrollCommand("scrollNext"), true)
  assert.equal(isScrollCommand("nextPage"), false)

  // Auto-scroll off for the manual checks (the defaults were asserted at startup)
  let s2 = (await f2.request("getState", {})) as AppState
  s2 = (await f2.request("setSettings", {settings: {...s2.settings, autoScroll: false, dictateFilter: "trigger"}})) as AppState
  // Re-bind the glasses mic subscription to this (restarted) session.
  s2 = (await f2.request("setSettings", {settings: {...s2.settings, voiceControl: false}})) as AppState
  s2 = (await f2.request("setSettings", {settings: {...s2.settings, voiceControl: true}})) as AppState
  s2 = (await f2.request("clearAll", {})) as AppState
  s2 = (await f2.request("clearNotes", {})) as AppState
  assert.equal(s2.items.length, 0, "board cleared for the doc tests")
  assert.equal(s2.notes.length, 0)

  // Phone → glasses: 📄 긴 글/피클 답변 card (showDoc RPC)
  const answer = [
    "여성일 12월 27일 발정 감정 결과 요약입니다.",
    "0612 수정 — 난포 18mm, 황체 없음. 오후 4시 재확인 권장.",
    "0231 낭종 — 좌측 난소 3cm 낭종, 다음 주 재검.",
    "0455 감정 — 임신 확인, 재감정 불필요.",
    "결론: 0612는 오후 4시에 재확인 후 수정하고, 0231은 다음 주 초음파로 낭종 크기를 다시 확인합니다.",
  ].join("\n")
  s2 = (await f2.request("showDoc", {text: answer, title: "피클 답변"})) as AppState
  assert.ok(s2.doc, "doc overlay pinned")
  assert.equal(s2.scroll?.kind, "doc")
  assert.equal(s2.items.length, 0, "doc does not touch the checklist")
  assert.equal(s2.notes.length, 0, "doc does not touch dictation notes")
  let dlines = board(f2).lines
  assert.match(dlines[0] || "", /^📄 피클 답변 \[1\/\d+\]$/, "doc header = 📄 제목 [1/n]")
  assert.ok(dlines.length <= 7, "doc = header + 6-row window (v1.3.0 7-row screen)")
  assert.ok(dlines.slice(1).every((l) => emWidth(l) <= LINE_MAX_UNITS + 1e-9), "doc rows wrap to 54 units")
  assert.equal(s2.scroll?.overflow, true, "long answer taller than 6 body rows → auto-scroll")
  const docRows = s2.scroll?.rows || 0
  const docWindows = s2.scroll?.windows || 0
  assert.equal(docWindows, docRows - 6 + 1, "one row per step")

  // Every wrapped row of the answer is shown in order (nothing clipped)
  s2 = (await f2.request("setSettings", {settings: {...s2.settings, autoScroll: true, scrollSpeed: "normal"}})) as AppState
  const seenDoc: string[] = []
  for (let i = 0; i < 30; i++) {
    const cur = (await f2.request("getState", {})) as AppState
    for (const r of cur.scroll?.visible || []) if (seenDoc.indexOf(r) === -1) seenDoc.push(r)
    if (i > 0 && cur.scroll?.window === cur.scroll?.windows) break
    await scrollTickForTest()
  }
  assert.equal(seenDoc.length, docRows, "auto-scroll visits every wrapped row of the long text")
  assert.ok(seenDoc.join(" ").includes("0455 감정"), "the end of the answer is shown too")

  // End hold then loop back to the top
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.scroll?.window, docWindows, "at the last window")
  await scrollTickForTest()
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.scroll?.window, docWindows, "holds on the last window for one interval")
  await scrollTickForTest()
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.scroll?.window, 1, "loops back to the first window")
  assert.equal(board(f2).lines[0], `📄 피클 답변 [1/${docWindows}]`)

  // Voice scroll controls (never stored as notes, work on the doc overlay)
  await hear(f2, "스크롤 멈춰")
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.settings.autoScroll, false, '"스크롤 멈춰" turns auto-scroll off')
  assert.match(s2.lastVoice || "", /자동 스크롤 멈춤/)
  assert.ok(s2.doc, "scroll controls leave the doc on screen")
  await scrollTickForTest()
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.scroll?.window, 1, "no automatic movement while stopped")
  await hear(f2, "다음")
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.scroll?.window, 2, '"다음" → one row down')
  await hear(f2, "다시 처음")
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.scroll?.window, 1, '"다시 처음" → back to the top')
  await hear(f2, "스크롤 켜")
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.settings.autoScroll, true, '"스크롤 켜" turns auto-scroll on')
  assert.equal(s2.notes.length, 0, "scroll voice commands are never stored as notes")

  // Manual step buttons (scrollStep RPC) while auto-scroll is off
  s2 = (await f2.request("setSettings", {settings: {...s2.settings, autoScroll: false, scrollSpeed: "fast"}})) as AppState
  assert.equal(s2.scroll?.window, 1, "toggling auto-scroll/speed keeps the reading position")
  s2 = (await f2.request("scrollStep", {delta: 1})) as AppState
  assert.equal(s2.scroll?.window, 2, "scrollStep +1")
  s2 = (await f2.request("scrollStep", {delta: -1})) as AppState
  assert.equal(s2.scroll?.window, 1, "scrollStep -1")

  // Dictation while reading the doc keeps the doc on the glasses (notes still recorded)
  await hear(f2, "기록 3745 임신")
  s2 = (await f2.request("getState", {})) as AppState
  assert.ok(s2.doc, "doc stays on the glasses while dictating")
  assert.equal(s2.notes.length, 1, "dictation still recorded in the background")
  assert.equal(s2.notes[0]?.text, "3745 임신")
  assert.equal(s2.scroll?.kind, "doc")

  // Close the doc: single tap on the glasses / "닫아" / closeDoc RPC
  f2.emit(f2.session.input.onTouch, {kind: "single_tap"})
  await f2.settled(20)
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.doc ?? null, null, "single tap closes the doc")
  assert.deepEqual(board(f2).lines.slice(1), ["3745 임신"], "board back (notes-only)")

  s2 = (await f2.request("showDoc", {text: answer})) as AppState
  assert.match(board(f2).lines[0] || "", /^📄 긴 글 \[1\/\d+\]$/, "no title → 📄 긴 글")
  await hear(f2, "닫아")
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.doc ?? null, null, '"닫아" closes the doc')
  s2 = (await f2.request("showDoc", {text: answer, title: "메모"})) as AppState
  s2 = (await f2.request("closeDoc", {})) as AppState
  assert.equal(s2.doc ?? null, null, "closeDoc RPC closes the doc")

  // Doc overlay and scroll window are transient — never written to session.storage
  const savedDoc = JSON.parse(f2.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(savedDoc.doc ?? null, null, "doc overlay is not persisted")
  assert.equal(savedDoc.scroll ?? null, null, "scroll window is not persisted")

  // Real timer: fast = 1.5s per row (the same path the glasses use)
  s2 = (await f2.request("showDoc", {text: answer, title: "타이머"})) as AppState
  s2 = (await f2.request("setSettings", {settings: {...s2.settings, autoScroll: true, scrollSpeed: "fast"}})) as AppState
  assert.equal(s2.scroll?.window, 1)
  await new Promise((r) => setTimeout(r, 1650))
  await f2.settled(20)
  s2 = (await f2.request("getState", {})) as AppState
  assert.equal(s2.scroll?.window, 2, "1.5s fast timer slid one row")

  // Long press hides / shows; the doc is still there when shown again
  f2.emit(f2.session.input.onTouch, {kind: "long_press"})
  await f2.settled(20)
  assert.deepEqual(lastFrame(f2), [], "hidden → cleared frame")
  f2.emit(f2.session.input.onTouch, {kind: "long_press"})
  await f2.settled(20)
  assert.equal(((await f2.request("getState", {})) as AppState).doc?.title, "타이머", "doc still there after show again")

  stopTimersForTest()

  // 16) v1.3.0 — 한 화면 줄 수 설정 · 호스트 capacity 추적 · 음성 구독 폴백
  const f3 = fakeSession<Channels>()
  f3.connect(true, "Even Realities G2")
  // Simulate a host where forLanguage() throws → the app must fall back to on().
  ;(f3.session.transcription as unknown as {forLanguage: () => never}).forLanguage = () => {
    throw new Error("forLanguage unavailable")
  }
  await startMiniapp(f3.session)
  await f3.settled(20)
  setCapabilities(f3, G2_CAPS)
  await f3.settled(20)
  let s3 = (await f3.request("getState", {})) as AppState
  assert.equal(s3.voice?.subscribed, true, "v1.3.0: forLanguage failure → on() fallback keeps the mic subscribed")
  assert.equal(s3.voice?.mode, "auto", "fallback subscription mode = auto (on)")
  f3.hear("3745 완료")
  await f3.settled(20)
  s3 = (await f3.request("getState", {})) as AppState
  assert.ok((s3.voice?.lastAt || 0) > 0, "fallback stream delivers events (last receive time)")
  assert.equal(s3.voice?.lastText, "3745 완료")
  assert.equal(s3.voice?.lastFinal, true, "final utterance flagged as final")

  // (A fresh fake with no storage keeps the previous in-memory board → clear it.)
  await f3.request("clearAll", {})
  await f3.request("clearNotes", {})
  s3 = (await f3.request("setText", {text: long, title: "여성일"})) as AppState
  assert.equal(board(f3).lines.length, 7, "default auto (no host capacity) → 7 rows total (1 header + 6 body)")
  s3 = (await f3.request("setSettings", {settings: {...s3.settings, screenRows: 5}})) as AppState
  let l3 = board(f3).lines
  assert.equal(l3.length, 5, "5줄 setting → header + 4 body rows")
  assert.equal(l3[4], "□ 0103 항목4", "page 1 shows 4 items at 5줄")
  assert.equal(s3.pages, 3, "10 items / 4 per page = 3 pages at 5줄")
  assert.equal(s3.pageSize, 4, "pageSize follows the screen rows (5 total → 4 body)")
  s3 = (await f3.request("setSettings", {settings: {...s3.settings, screenRows: 8}})) as AppState
  l3 = board(f3).lines
  assert.equal(l3.length, 8, "8줄 setting → header + 7 body rows")
  assert.equal(s3.pageSize, 7, "pageSize follows the screen rows (8 total → 7 body)")
  assert.equal(s3.pages, 2, "10 items / 7 per page = 2 pages at 8줄")

  // Host textLayout capacity (자동 = 최대): capacity 5 → 4 body rows.
  f3.answer(f3.session.display.render, async (_els: unknown, opts?: {includeTextLayout?: boolean}) => {
    if (opts?.includeTextLayout) {
      return {status: "displayed", textLayout: {board: {lines: [], lineStarts: [], capacity: 5, truncated: false}}}
    }
    return {status: "displayed"}
  })
  s3 = (await f3.request("setSettings", {settings: {...s3.settings, screenRows: "auto"}})) as AppState
  const rendersBeforeProbe = f3.calls.filter((c) => c.api === "display.render").length
  s3 = (await f3.request("rerender", {})) as AppState
  const probeCall = f3.calls.filter((c) => c.api === "display.render")[rendersBeforeProbe]
  assert.equal(
    (probeCall?.args[1] as {includeTextLayout?: boolean} | undefined)?.includeTextLayout,
    true,
    "v1.3.0: capacity probe asks the host with includeTextLayout: true",
  )
  l3 = board(f3).lines
  assert.equal(l3.length, 5, "host capacity 5 → header + 4 body rows")
  assert.equal(s3.scroll?.viewport, 4, "scroll viewport follows the host capacity")
  assert.equal(s3.scroll?.visible.length, 4)

  // Phone can still override the host capacity (7줄 → 6 body rows).
  s3 = (await f3.request("setSettings", {settings: {...s3.settings, screenRows: 7}})) as AppState
  l3 = board(f3).lines
  assert.equal(l3.length, 7, "7줄 setting overrides host capacity 5 → 6 body rows")

  stopTimersForTest()

  console.log(
    "smoke test OK —",
    renderCalls(fake).length + renderCalls(f2).length,
    "renders,",
    fake.storage.size,
    "storage keys, unified board = 1 text element (v1.3.0 7-row screen + host capacity + screenRows 5~8 + voice forLanguage/on + 마지막 인식; v1.2.0 auto-scroll + doc overlay; v1.1.0 cow history; v1.0.5 filters; v1.0.6 voice share/clear)",
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
