/**
 * Smoke test — drives the real background logic with the SDK's fake session
 * (no phone, no glasses).  Run: bun run test/smoke.ts
 *
 * v1.0.1: the glasses board is rendered as ONE text element (id "board")
 * instead of 7 separate elements, and the render result + display
 * capabilities are reported to the UI as AppState.displayDebug / displayDiag.
 */

import assert from "node:assert/strict"
import {fakeSession} from "@mentra/miniapp/testing"
import type {AppState, Channels, DisplayDiagnostics} from "../src/shared/channels"
import {startMiniapp} from "../src/background/app"
import {normalizeDictation} from "../src/shared/voice"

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
  assert.deepEqual(el.box, {x: 8, y: 6, w: 560, h: 276}, "board box = canvas inset 8px / 6px")
  assert.deepEqual(el.style, {breakMode: "word"})
  return {el, lines: el.text.split("\n")}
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

  // Initial state: empty list → clear frame.
  assert.equal(renderCalls(fake).length, 1, "initial render")
  assert.deepEqual(renderCalls(fake)[0][0], [], "initial frame is empty")

  let st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items.length, 0)
  assert.ok(st.displayDebug, "displayDebug is always present")
  assert.match(st.displayDebug || "", /화면 정보 없음/, "no display capabilities yet → assumed size")
  assert.equal(st.displayDiag?.ready, false, "displayDiag.ready false until capabilities.display arrives")

  // Capabilities arrive late → the app re-renders on its own.
  let rendersBefore = renderCalls(fake).length
  setCapabilities(fake, G2_CAPS)
  await fake.settled(20)
  assert.equal(renderCalls(fake).length, rendersBefore + 1, "capabilities event triggers re-render")
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.displayDiag?.ready, true)
  assert.equal(st.displayDiag?.width, 576)
  assert.equal(st.displayDiag?.height, 288)
  assert.equal(st.displayDiag?.canPosition, true)
  assert.equal(st.displayDebug, "안경: 576×288 · cleared", "empty list → cleared frame")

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
  assert.equal(lines.length, 5, "header + 4 items in one text element")
  assert.match(lines[0] as string, /피클 체크리스트/, "generic title → default")
  assert.match(lines[0] as string, /1\/1/, "page 1/1")
  assert.equal(lines[1], "□ 여성일 체크리스트")
  assert.equal(lines[2], "□ 0612 수정")
  assert.equal(lines[4], "□ 0455 감정")

  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.displayDebug, "안경: 576×288 · displayed")
  assert.deepEqual(st.displayDiag?.dropped, undefined)
  assert.equal(st.displayDiag?.degraded, false)

  // "ready" event also re-renders (covers hosts that announce ready late).
  rendersBefore = renderCalls(fake).length
  fake.emitEvent("ready", undefined)
  await fake.settled(20)
  assert.equal(renderCalls(fake).length, rendersBefore + 1, "ready event re-renders")

  // 2) UI RPC: toggle an item, read state.
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items.length, 4)
  assert.equal(st.notifications.length, 1)
  const target = st.items[2] as {id: string; text: string}
  st = (await fake.request("toggleItem", {id: target.id})) as AppState
  assert.equal(st.items[2]?.done, true)
  lines = board(fake).lines
  assert.equal(lines[3], "✓ 0231 낭종", "glasses synced on check")

  // 3) Single tap on glasses checks the next unchecked item on this page.
  fake.emit(fake.session.input.onTouch, {kind: "single_tap"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[0]?.done, true, "single tap checks first unchecked on page")
  assert.equal(st.items[2]?.done, true, "already checked stays")
  lines = board(fake).lines
  assert.equal(lines[1], "✓ 여성일 체크리스트")
  assert.match(lines[0] as string, /✓ 2\/4/)

  // Double tap undoes last.
  fake.emit(fake.session.input.onTouch, {kind: "double_tap"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[0]?.done, false, "double tap undo")
  assert.equal(board(fake).lines[1], "□ 여성일 체크리스트")

  // 4) Long list → pagination; swipe_up goes to next page.
  const long = Array.from({length: 10}, (_, i) => `0${100 + i} 항목${i + 1}`).join("\n")
  st = (await fake.request("setText", {text: long, title: "여성일"})) as AppState
  assert.equal(st.items.length, 10)
  assert.equal(st.pages, 2, "10 items / 6 per page = 2 pages")
  lines = board(fake).lines
  assert.equal(lines.length, 7, "header + 6 items on page 1")
  assert.match(lines[0] as string, /여성일\s+1\/2/, "header title + page")

  fake.emit(fake.session.input.onTouch, {kind: "swipe_up"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.page, 1, "swipe_up → next page")
  lines = board(fake).lines
  assert.equal(lines.length, 5, "header + 4 items on page 2")

  // 4b) Voice commands through the glasses mic (session.transcription.on).
  //     v1.0.2: "3745 완료" / "3745 취소" / "다음 페이지" …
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
  assert.equal(st.pages, 2)
  assert.equal(st.page, 0)
  assert.equal(st.settings.voiceControl, true, "voice control defaults on")

  // Interim (isFinal:false) transcripts are ignored.
  fake.hear("0612 완료", false)
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[0]?.done, false, "interim result ignored")

  // "0612 완료" → check; glasses redraw with ✓ and lastVoice shows feedback.
  rendersBefore = renderCalls(fake).length
  fake.hear("0612 완료")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[0]?.done, true, "voice 완료 checks the matching number")
  assert.equal(st.items[1]?.done, false, "other items untouched")
  assert.ok(renderCalls(fake).length > rendersBefore, "voice command re-renders glasses")
  assert.equal(board(fake).lines[1], "✓ 0612 수정")
  assert.match(st.lastVoice || "", /0612 수정/, "lastVoice feedback reflects the command")

  // Spaced digits "3 7 4 5" and Korean digit names "영 이 삼 일" normalize.
  fake.hear("3 7 4 5 완료")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[3]?.done, true, "\"3 7 4 5 완료\" → 3745")

  fake.hear("영 이 삼 일 완료")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[1]?.done, true, "Korean digit names → 0231")

  // Several numbers in one sentence.
  fake.hear("0455 3746 오케이")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[2]?.done, true, "multi-number 1")
  assert.equal(st.items[4]?.done, true, "multi-number 2")

  // "해제" unchecks; leading zeros may be dropped by STT ("231" ↔ 0231).
  fake.hear("0612 해제")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[0]?.done, false, "해제 unchecks")

  fake.hear("231 취소")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[1]?.done, false, "\"231 취소\" matches 0231")

  // A number with no check/undo keyword does nothing.
  fake.hear("3745")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[3]?.done, true, "number without keyword changes nothing")

  // Item text (no number) matching: "여성일 마무리 완료".
  fake.hear("여성일 마무리 완료")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[8]?.done, true, "item text match checks it")

  // Page / screen voice commands.
  fake.hear("다음 페이지")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.page, 1, "\"다음 페이지\" → next page")
  assert.match(board(fake).lines[0] as string, /2\/2/, "glasses show page 2")

  fake.hear("이전 쪽")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.page, 0, "\"이전 쪽\" → previous page")

  // "되돌리기" undoes the last check (여성일 마무리).
  fake.hear("되돌리기")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[8]?.done, false, "\"되돌리기\" undoes the last check")

  fake.hear("화면 숨겨")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.visible, false, "\"화면 숨겨\" hides the display")
  assert.deepEqual(lastFrame(fake), [], "hidden → clear frame")

  fake.hear("화면 켜")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.visible, true, "\"화면 켜\" shows again")
  assert.equal(lastFrame(fake)[0]?.id, "board")

  // Voice control off → commands ignored; on again → works.
  st = (await fake.request("setSettings", {settings: {...st.settings, voiceControl: false}})) as AppState
  assert.equal(st.settings.voiceControl, false)
  fake.hear("0111 완료")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[5]?.done, false, "voice off → ignored")

  st = (await fake.request("setSettings", {settings: {...st.settings, voiceControl: true}})) as AppState
  assert.equal(st.settings.voiceControl, true)
  fake.hear("0111 완료")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[5]?.done, true, "voice on again → works")

  // 5) Long press hides the glasses; long press again shows.
  fake.emit(fake.session.input.onTouch, {kind: "long_press"})
  await fake.settled(20)
  assert.deepEqual(lastFrame(fake), [], "hidden → clear frame")
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.displayDebug, "안경: 576×288 · cleared")
  fake.emit(fake.session.input.onTouch, {kind: "long_press"})
  await fake.settled(20)
  assert.equal(lastFrame(fake).length, 1, "shown again")
  assert.equal(lastFrame(fake)[0]?.id, "board")

  // 6) Keyword-matched notification from another app replaces and pins.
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
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.title, "권영학")
  assert.equal(st.items.length, 2)
  assert.equal(st.items[0]?.done, true, "[x] parsed as done")
  assert.equal(st.sourceId, "notif:n-2")
  assert.equal(st.page, 0)
  assert.equal(st.notifications.length, 2)
  lines = board(fake).lines
  assert.equal(lines[0], "권영학  1/1  ✓ 1/2")
  assert.equal(lines[1], "✓ 0412 감정")
  assert.equal(lines[2], "□ 0520 수정")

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
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notifications.length, 2, "unmatched ignored")

  // 7) Pin an older notification from the list; delete one; settings; clear.
  st = (await fake.request("pinNotification", {id: "n-1"})) as AppState
  assert.equal(st.items.length, 4)
  assert.equal(st.sourceId, "notif:n-1")

  st = (await fake.request("setSettings", {settings: {...st.settings, autoPin: false}})) as AppState
  assert.equal(st.settings.autoPin, false)
  st = (await fake.request("setSettings", {settings: {...st.settings, autoPin: true}})) as AppState

  st = (await fake.request("deleteNotification", {id: "n-2"})) as AppState
  assert.equal(st.notifications.length, 1)

  // 8) Render diagnostics: blocked / degraded / dropped reach the UI badge,
  //    and the explicit "rerender" RPC forces a fresh render.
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

  // The UI gets the same state (displayDebug included) over the "state" channel.
  fake.open()
  await fake.settled(20)
  const pushed = fake.last("state") as AppState | undefined
  assert.ok(pushed, "state pushed to UI on open")
  assert.equal(pushed?.displayDebug, "안경: 576×288 · displayed")

  st = (await fake.request("clearAll", {})) as AppState
  assert.equal(st.items.length, 0)
  assert.equal(st.visible, true)
  assert.deepEqual(lastFrame(fake), [], "clearAll empties glasses")
  assert.equal(st.displayDebug, "안경: 576×288 · cleared")

  // 9) Persistence: state is in session.storage.
  assert.ok(fake.storage.get("pickleG2.state.v1"), "state persisted")

  // 10) v1.0.3 field dictation (현장 받아쓰기): mode switch, normalization,
  //     live lines on the glasses, delete commands, paging, share/copy.
  assert.equal(normalizeDictation("3 7 4 5"), "3745", "spaced digits join")
  assert.equal(normalizeDictation("삼칠사오"), "3745", "Korean digit run → digits")
  assert.equal(normalizeDictation("구 일 공 사 3745"), "9104 3745", "Korean digits keep the next number separate")
  assert.equal(normalizeDictation("9104 임신"), "9104 임신", "임신 stays a word")
  assert.equal(normalizeDictation("1234 공태 피지"), "1234 공태 피지", "공태 · 피지 stay words")
  assert.equal(normalizeDictation("4496 1646 sf"), "4496 1646 sf")
  assert.equal(normalizeDictation("0588 무발정 수정"), "0588 무발정 수정", "무발정 · 수정 stay words")

  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.mode, "checklist", "default mode is checklist")
  assert.equal(st.notes.length, 0)
  assert.equal(st.notesPages, 1)

  // "기록 시작" enters dictation — works even while the checklist is empty.
  fake.hear("기록 시작")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.mode, "dictate", "\"기록 시작\" enters dictation")
  assert.equal(st.visible, true)
  lines = board(fake).lines
  assert.equal(lines[0], "[현장 받아쓰기]  1/1  ✎ 0")
  assert.match(lines[1] as string, /받아씁니다/, "listening hint while empty")

  // Each final utterance becomes one line, shown on the glasses right away.
  fake.hear("여성일 3745 1624")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notes.length, 1)
  assert.equal(st.notes[0]?.text, "여성일 3745 1624")
  assert.ok((st.notes[0]?.ts || 0) > 0, "note carries a timestamp")
  lines = board(fake).lines
  assert.equal(lines[0], "[현장 받아쓰기]  1/1  ✎ 1")
  assert.equal(lines[1], "여성일 3745 1624", "dictated line rendered on glasses")
  assert.match(st.lastVoice || "", /여성일 3745 1624/, "lastVoice feedback")

  // Interim transcripts are ignored in dictation too.
  fake.hear("9999 임신", false)
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notes.length, 1, "interim transcript not saved")

  fake.hear("3 7 4 5")
  await fake.settled(20)
  fake.hear("삼칠사오")
  await fake.settled(20)
  fake.hear("4496 1646 sf")
  await fake.settled(20)
  fake.hear("9104 임신")
  await fake.settled(20)
  fake.hear("1234 공태 피지")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.deepEqual(
    st.notes.map((n) => n.text),
    ["여성일 3745 1624", "3745", "3745", "4496 1646 sf", "9104 임신", "1234 공태 피지"],
    "dictation normalizes digits and keeps field words",
  )
  lines = board(fake).lines
  assert.equal(lines.length, 7, "header + 6 dictated lines max")
  assert.equal(lines[6], "1234 공태 피지", "latest line at the bottom")

  // 7th line → 2 pages; the board stays on the newest page (last 6 lines).
  fake.hear("구 일 공 사 임신")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notes.length, 7)
  assert.equal(st.notes[6]?.text, "9104 임신")
  assert.equal(st.notesPages, 2, "7 notes / 6 per page = 2 pages")
  assert.equal(st.notesPage, 0, "new note returns to the newest page")
  lines = board(fake).lines
  assert.equal(lines.length, 7)
  assert.equal(lines[0], "[현장 받아쓰기]  1/2  ✎ 7")
  assert.equal(lines[1], "3745", "newest page starts at the 2nd note")
  assert.equal(lines[6], "9104 임신")

  // Swipe up/down + voice page commands move through dictated pages.
  fake.emit(fake.session.input.onTouch, {kind: "swipe_up"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notesPage, 1, "swipe_up → older notes page")
  lines = board(fake).lines
  assert.equal(lines.length, 2, "header + 1 older line")
  assert.equal(lines[1], "여성일 3745 1624")
  fake.emit(fake.session.input.onTouch, {kind: "swipe_down"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notesPage, 0)
  fake.hear("다음 페이지")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notesPage, 1, "\"다음 페이지\" pages notes, not saved")
  assert.equal(st.notes.length, 7)
  fake.emit(fake.session.input.onTouch, {kind: "triple_tap"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notesPage, 0, "triple tap returns to newest notes page")
  fake.hear("이전 페이지")
  await fake.settled(20)
  fake.hear("다음 페이지")
  await fake.settled(20)
  fake.hear("이전 페이지")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notesPage, 0)
  assert.equal(st.notes.length, 7, "page commands never stored as notes")

  // "방금 삭제" / "마지막 삭제" / "지워" delete the last line, never stored.
  fake.hear("방금 삭제")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notes.length, 6, "\"방금 삭제\" removes the last line")
  assert.equal(st.notes.some((n) => n.text.indexOf("삭제") !== -1), false, "command not stored")
  assert.match(st.lastVoice || "", /삭제/)
  fake.hear("마지막 삭제")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notes.length, 5, "\"마지막 삭제\" removes the last line")
  fake.hear("지워")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notes.length, 4, "\"지워\" removes the last line")
  assert.equal(st.notes[3]?.text, "4496 1646 sf")

  // Double tap on the glasses also deletes the last dictated line.
  fake.emit(fake.session.input.onTouch, {kind: "double_tap"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.notes.length, 3, "double tap deletes the last line in dictation")
  assert.equal(st.notes[2]?.text, "3745")
  assert.equal(st.mode, "dictate", "still in dictation")

  // Hide / show inside dictation.
  fake.hear("화면 숨겨")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.visible, false)
  assert.deepEqual(lastFrame(fake), [], "hidden → clear frame")
  fake.emit(fake.session.input.onTouch, {kind: "long_press"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.visible, true, "long press shows the dictation board again")
  assert.equal(lastFrame(fake)[0]?.id, "board")

  // "기록 끝" returns to checklist; nothing from the command is saved.
  fake.hear("기록 끝")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.mode, "checklist", "\"기록 끝\" returns to checklist")
  assert.equal(st.notes.length, 3)
  assert.equal(st.notes.some((n) => n.text.indexOf("기록") !== -1), false, "end command not stored")
  assert.deepEqual(lastFrame(fake), [], "empty checklist → clear frame")

  // "받아쓰기" / "메모 시작" enter too; "체크리스트" ends dictation.
  fake.hear("받아쓰기")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.mode, "dictate", "\"받아쓰기\" enters dictation")
  fake.hear("4567 임신")
  await fake.settled(20)
  fake.hear("체크리스트")
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.mode, "checklist", "\"체크리스트\" → checklist mode")
  assert.equal(st.notes.length, 4)
  assert.equal(st.notes[3]?.text, "4567 임신")

  // UI RPC for the dictation tab: tab switch, edit, copy, share, delete, clear.
  st = (await fake.request("setMode", {mode: "dictate"})) as AppState
  assert.equal(st.mode, "dictate")
  assert.equal(st.visible, true)
  const note0 = st.notes[0] as {id: string; text: string}
  st = (await fake.request("updateNote", {id: note0.id, text: "  여성일 3745  1624 "})) as AppState
  assert.equal(st.notes[0]?.text, "여성일 3745 1624", "edit trims/collapses spaces")

  // 전체 복사 → host clipboard, one line per note.
  const copied = (await fake.request("copyNotes", {})) as {ok: boolean; error?: string}
  assert.equal(copied.ok, true, "copyNotes ok")
  const clipCall = fake.calls.filter((c) => c.api === "system.copyToClipboard").pop()
  assert.ok(clipCall, "system.copyToClipboard called")
  assert.equal(clipCall?.args[0], st.notes.map((n) => n.text).join("\n"), "clipboard text = notes joined by newline")

  // 피클로 공유 → OS share sheet text.
  const shared = (await fake.request("shareNotes", {title: "현장 받아쓰기"})) as {ok: boolean; error?: string}
  assert.equal(shared.ok, true, "shareNotes ok")
  const shareCall = fake.calls.filter((c) => c.api === "system.share").pop()
  assert.ok(shareCall, "system.share called")
  assert.deepEqual(shareCall?.args[0], {
    text: st.notes.map((n) => n.text).join("\n"),
    title: "현장 받아쓰기",
  })

  // ✕ remove, 모두 비우기, and back to the checklist tab.
  const note1 = st.notes[1] as {id: string}
  st = (await fake.request("removeNote", {id: note1.id})) as AppState
  assert.equal(st.notes.length, 3)
  st = (await fake.request("setNotesPage", {page: 5})) as AppState
  assert.equal(st.notesPage, 0, "setNotesPage clamps to the last page")
  st = (await fake.request("clearNotes", {})) as AppState
  assert.equal(st.notes.length, 0)
  lines = board(fake).lines
  assert.equal(lines[0], "[현장 받아쓰기]  1/1  ✎ 0")
  // empty dictation shows the header + hint again
  st = (await fake.request("setMode", {mode: "checklist"})) as AppState
  assert.equal(st.mode, "checklist")

  // Mode + notes are persisted in the same storage record.
  const saved = JSON.parse(fake.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(saved.mode, "checklist")
  assert.ok(Array.isArray(saved.notes), "notes saved in storage")

  console.log(
    "smoke test OK —",
    renderCalls(fake).length,
    "renders,",
    fake.storage.size,
    "storage keys, board = 1 text element",
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
