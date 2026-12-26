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
 */

import assert from "node:assert/strict"
import {fakeSession} from "@mentra/miniapp/testing"
import type {AppState, Channels, DisplayDiagnostics} from "../src/shared/channels"
import {startMiniapp} from "../src/background/app"
import {filterDictation, normalizeDictation} from "../src/shared/voice"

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
  assert.equal(el.style?.breakMode, "word")
  assert.equal(el.style?.maxLines, 7, "header + 6 body lines = 7 maxLines")
  return {el, lines: el.text.split("\n")}
}

async function hear(fake: Fake, text: string, isFinal = true) {
  fake.hear(text, isFinal)
  await fake.settled(20)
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

  // 4) Long checklist only → pagination 6 per page; swipe_up goes to next page.
  const long = Array.from({length: 10}, (_, i) => `0${100 + i} 항목${i + 1}`).join("\n")
  st = (await fake.request("setText", {text: long, title: "여성일"})) as AppState
  assert.equal(st.items.length, 10)
  assert.equal(st.pages, 2, "10 items / 6 per page = 2 pages (checklist only)")
  lines = board(fake).lines
  assert.equal(lines.length, 7, "header + 6 items on page 1")
  assert.equal(lines[0], "✓ 0/10 · ✎ 0 · 🎙대기", "header: counts + mic badge (title omitted when it no longer fits)")

  fake.emit(fake.session.input.onTouch, {kind: "swipe_up"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.page, 1, "swipe_up → next page")
  lines = board(fake).lines
  assert.equal(lines.length, 5, "header + 4 items on page 2")
  assert.equal(lines[4], "□ 0109 항목10")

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

  // Interim (isFinal:false) transcripts are ignored.
  await hear(fake, "0612 완료", false)
  st = await stateOf(fake)
  assert.equal(st.items[0]?.done, false, "interim result ignored")
  assert.equal(st.notes.length, 0)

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
  assert.equal(lines[0], "✓ 1/9 · ✎ 1 · 🎙전체")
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
  assert.equal(st.notesPages, 2, "8 notes / 6 per window = 2 windows")
  assert.equal(st.notesPage, 0, "newest window is shown")
  lines = board(fake).lines
  assert.equal(lines.length, 7, "header + newest 6 dictated lines")
  assert.equal(lines[0], "✎ 8 · 1/2 · 🎙전체")
  assert.equal(lines[1], "1234 공태 피지", "oldest line of the newest window at the top")
  assert.equal(lines[6], "9050 수정", "latest line at the bottom")

  // 9th line → old lines scroll up, the new line is visible at the bottom.
  await hear(fake, "9060 검진")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 9)
  assert.equal(st.notesPage, 0)
  lines = board(fake).lines
  assert.equal(lines.length, 7)
  assert.equal(lines[1], "9010 무발정", "auto-scroll: previous top line pushed off")
  assert.equal(lines[5], "9050 수정")
  assert.equal(lines[6], "9060 검진", "auto-scroll: new line visible at the bottom")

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
  assert.equal(lines[1], "9020 임신", "window = last 6 notes")

  // 6) Simultaneous display & action: checklist page (≤3) + newest notes (≤3).
  st = (await fake.request("clearNotes", {})) as AppState
  assert.equal(st.notes.length, 0)
  const simList = ["0612 수정", "0231 낭종", "0455 감정", "3745 낭종", "3746 검진"].join("\n")
  st = (await fake.request("setText", {text: simList, title: "여성일"})) as AppState
  lines = board(fake).lines
  assert.equal(lines.length, 6, "checklist only → header + 5 items (max 6)")
  assert.equal(lines[0], "✓ 0/5 · ✎ 0 · 🎙전체")

  // "3745 임신": dictated AND auto-checks 3745.
  await hear(fake, "3745 임신")
  st = await stateOf(fake)
  assert.equal(st.items[3]?.done, true, "dictated number auto-checks the checklist item")
  assert.equal(st.notes[0]?.text, "3745 임신")
  assert.equal(st.pages, 2, "5 items / 3 per page when the board is shared")
  lines = board(fake).lines
  assert.equal(lines[0], "✓ 1/5 · ✎ 1 · 🎙전체")
  assert.equal(lines[1], "□ 0612 수정", "checklist top area")
  assert.equal(lines[3], "□ 0455 감정")
  assert.equal(lines[4], "✎ 3745 임신", "dictation bottom area")
  assert.equal(lines.length, 5)

  await hear(fake, "4496 1646 sf")
  await hear(fake, "9104 임신")
  st = await stateOf(fake)
  lines = board(fake).lines
  assert.equal(lines.length, 7, "header + 3 checklist + 3 notes")
  assert.equal(lines[4], "✎ 3745 임신")
  assert.equal(lines[5], "✎ 4496 1646 sf")
  assert.equal(lines[6], "✎ 9104 임신")

  // 4 notes → the oldest of the 3-note window scrolls off.
  await hear(fake, "1234 공태 피지")
  st = await stateOf(fake)
  assert.equal(st.notesPages, 2, "4 notes / 3 per window = 2 windows")
  lines = board(fake).lines
  assert.equal(lines[0], "✓ 1/5 · ✎ 4 · 🎙전체")
  assert.equal(lines[4], "✎ 4496 1646 sf", "auto-scroll within the 3-line dictation area")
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
  assert.equal(lines.length, 6, "header + 2 items + 3 notes")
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
  assert.equal(lines[2], "✓ 3746 검진")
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

  // 7) Long lines are shortened so every line stays on one glasses row.
  const longItem = "가나다라마바사아자차카타파하가나다라마바사아자차카타파하"
  const truncList = [longItem, "0231 낭종", "0455 감정", "3745 낭종", "3746 검진", "0111 추가", "0222 추가"].join(
    "\n",
  )
  st = (await fake.request("setText", {text: truncList, title: "긴목록"})) as AppState
  lines = board(fake).lines
  assert.equal(lines.length, 7, "7 lines max even with a long item")
  assert.ok((lines[1] as string).endsWith("…"), "over-long item shortened with …")
  assert.ok((lines[1] as string).length < longItem.length + 3, "shortened line stays one row")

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
  assert.equal(lines[0], "✓ 1/2 · ✎ 7 · 🎙전체")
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
  assert.equal(lines[0], `✎ ${beforeRemove - 1} · 🎙전체`)
  assert.equal(lines[lines.length - 1], "0455 완료", "notes-only board keeps showing the newest lines")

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

  console.log(
    "smoke test OK —",
    renderCalls(fake).length,
    "renders,",
    fake.storage.size,
    "storage keys, unified board = 1 text element (auto-scroll + simultaneous + v1.0.5 filters + v1.0.6 voice share/clear)",
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
