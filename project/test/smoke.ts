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
 *
 * v1.4.0: 안경 머리글 음성 피드백(듣는 중 🎙 4초 · 필터됨 3초), 📝 받아쓰기 줄 구분
 * + bothShown()에서도 새 줄 자동 하단 스크롤, 기본 필터 smart, 대기 보드(빈 화면 대신
 * 항상 표시, "화면 숨겨"일 때만 render([])), clearBoard 후 새 명령에서 능동 render()(no
 * ifDisplayToken) 검증.
 *
 * v1.4.2: smart 필터를 기록·감정·수정 명령어만 통과하도록 축소 (업무 키워드만 있는
 * "8787 난산"·숫자 둘만 있는 "3745 1624" 는 필터됨).
 *
 * v1.5.0: smart 명령어 확장 — 처치 계열(처치·피지·주사·사이더·지엔) · 비육 · 분만 ·
 * 일정(→ 📅 [일정] …) · 농장 [이름](활성 농장: === 구분선 + 머리글 🏠 + 조회 우선 매칭,
 * 농장 해제/전체 농장 초기화).
 *
 * v1.5.1: 안경에는 잡담을 표시하지 않는다 — 필터를 통과해 받아쓰기로 저장될 말만
 * 안경에 보인다. 듣는 중(interim) 미리보기는 filterDictation 을 통과한 문구만 🎙 로
 * 띄우고(잡담 interim 은 안경 렌더 자체를 하지 않음), 걸러진 최종 발화는 안경 머리글의
 * `🎙 필터됨` 표시를 없애고 폰 받아쓰기 카드(state.voiceFiltered)에만 남긴다.
 */

import assert from "node:assert/strict"
import {fakeSession} from "@mentra/miniapp/testing"
import type {AppState, Channels, DisplayDiagnostics, LookupEntry} from "../src/shared/channels"
import {expireVoiceFlashForTest, scrollTickForTest, startMiniapp, stopTimersForTest} from "../src/background/app"
import {parseCowDb, searchCows, todayISO} from "../src/shared/cowdb"
import {
  classifyDictation,
  dictationNumbers,
  extractSortNumber,
  filterDictation,
  formatScheduleNote,
  isGroupDivider,
  isHistoryClose,
  isMemoCommand,
  isNavigationChatter,
  isScheduleCommand,
  isScrollCommand,
  isSortCommand,
  matchDictationCommand,
  normalizeDictation,
  parseCowLookup,
  parseFarmCommand,
  parseSortCommand,
  sortChecklistByNumber,
  stripRecordCommands,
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

/** Same shortening the background uses for the phone-side voiceFiltered label (14 chars + …). */
function shortLabelForTest(text: string): string {
  const t = text.trim()
  return t.length > 14 ? `${t.slice(0, 14)}…` : t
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

  // 0) Initial state: empty checklist + no notes → v1.4.0 idle board (never a blank screen).
  assert.equal(renderCalls(fake).length, 2, "initial render: capacity probe + real idle frame")
  let idleLines = board(fake).lines
  assert.equal(idleLines.length, 2, "idle board = header + one idle line")
  assert.equal(idleLines[0], "피클 G2 · 🎙자동", "idle header: app name + mic filter badge")
  assert.equal(idleLines[1], '🎙 대기 중 — "기록 …" 또는 개체번호로 시작', "idle line tells the user what to say")

  let st = await stateOf(fake)
  assert.equal(st.items.length, 0)
  assert.equal(st.notes.length, 0)
  assert.ok(st.displayDebug, "displayDebug is always present")
  assert.match(st.displayDebug || "", /화면 정보 없음/, "no display capabilities yet → assumed size")
  assert.equal(st.displayDiag?.ready, false, "displayDiag.ready false until capabilities.display arrives")
  assert.equal(st.settings.dictateEnabled, true, "v1.0.5: dictation on by default")
  assert.equal(st.settings.dictateFilter, "smart", "v1.4.0: default filter = smart (목적·업무 명령만 자동)")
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
  assert.equal(renderCalls(fake).length, rendersBefore + 2, "capabilities event re-probes capacity and re-renders (probe + real idle frame)")
  st = await stateOf(fake)
  assert.equal(st.displayDiag?.ready, true)
  assert.equal(st.displayDiag?.width, 576)
  assert.equal(st.displayDiag?.height, 288)
  assert.equal(st.displayDiag?.canPosition, true)
  assert.equal(st.displayDebug, "안경: 576×288 · displayed", "v1.4.0: empty board shows the idle board (displayed, not cleared)")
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
  assert.equal(lines[0], "✓ 0/4 · 📝 0 · 🎙자동", "header: ✓완료/전체 · 📝메모수 · mic filter badge (long default title omitted)")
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
  assert.match(lines[0] as string, /✓ 1\/4 · 📝 0/)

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
  assert.equal(lines[0], "여성일 · ✓ 0/10 · 📝 0 · 🎙자동", "header: title + counts + mic (no [w/n] while everything fits)")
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

  // Interim (isFinal:false) transcripts are never acted on — v1.4.0 shows the
  // recognized words right away in the glasses header (🎙 …), on the phone and
  // in the voice diagnostics (마지막 인식).
  await hear(fake, "0612 완료", false)
  st = await stateOf(fake)
  assert.equal(st.items[0]?.done, false, "interim result ignored")
  assert.equal(st.notes.length, 0)
  assert.match(st.lastVoice || "", /🎙 듣는 중: 0612 완료/, "v1.3.0: interim shows 🎙 듣는 중 on the phone")
  lines = board(fake).lines
  assert.equal(lines[0], "🎙 0612 완료", "v1.4.0: interim transcript is shown immediately in the glasses header")
  assert.equal(lines[1], "□ 0612 수정", "interim leaves the checklist body untouched")
  assert.equal(st.scroll?.header, "🎙 0612 완료", "phone preview shows the same 🎙 header")
  assert.equal(st.voice?.subscribed, true, "v1.3.0: voice subscription reported as subscribed")
  assert.equal(st.voice?.state, "subscribed")
  assert.equal(st.voice?.mode, "ko-KR", "v1.3.0: subscribed with forLanguage('ko-KR') like the translate app")
  assert.ok((st.voice?.lastAt || 0) > 0, "v1.3.0: last receive time recorded")
  assert.equal(st.voice?.lastText, "0612 완료")
  assert.equal(st.voice?.lastFinal, false, "interim is flagged as not final")

  // "0612 완료" → checks the item AND leaves the dictated line. The final line
  // replaces the interim header flash and the new 📝 line is visible at once.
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
  assert.equal(lines[0], "여성일 · ✓ 1/9 · 📝 1 · 🎙전체", "v1.2.0 wider row: the short list title now fits too")
  assert.equal(lines[1], "✓ 0612 수정")
  assert.equal(lines[2], "□ 0231 낭종")
  assert.equal(lines[3], "□ 0455 감정")
  assert.equal(lines[4], "📝 0612 완료", "dictated line in the bottom area")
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
  assert.deepEqual(board(fake).lines, ["피클 G2 · 🎙전체", '🎙 대기 중 — "기록 …" 또는 개체번호로 시작'], "nothing left → idle board (never blank)")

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
  assert.equal(lines[0], "📝 8 · 1/2 · 🎙전체", "header: notes · window · mic (no [w/n] while everything fits)")
  assert.equal(lines[1], "📝 1234 공태 피지", "newest 6 notes start at row 1")
  assert.equal(lines[6], "📝 9050 수정", "latest line at the bottom")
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
  assert.equal(lines[1], "📝 9010 무발정", "window = newest 6 notes")
  assert.equal(lines[5], "📝 9050 수정")
  assert.equal(lines[6], "📝 9060 검진", "new line visible at the bottom")
  assert.equal(lines[0], "📝 9 · 1/2 · 🎙전체")

  // Older window only on manual back-paging.
  await hear(fake, "다음 페이지")
  st = await stateOf(fake)
  assert.equal(st.page, 0, "no checklist pages → pages the dictation")
  assert.equal(st.notesPage, 1, "다음 페이지 → older dictation window")
  assert.equal(st.notes.length, 9, "page command never stored")
  lines = board(fake).lines
  assert.equal(lines.length, 4, "header + 3 older lines")
  assert.equal(lines[1], "📝 9104 임신")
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
  assert.equal(lines[6], "📝 9070 무발정", "newest line visible at the bottom")
  assert.equal(lines[1], "📝 9020 임신", "window = last 6 notes (all fit one screen)")
  assert.equal(st.scroll?.row, 0, "all 6 body rows fit → top row 0")

  // 6) Simultaneous display & action: checklist page (≤3) + newest notes (≤3).
  st = (await fake.request("clearNotes", {})) as AppState
  assert.equal(st.notes.length, 0)
  const simList = ["0612 수정", "0231 낭종", "0455 감정", "3745 낭종", "3746 검진"].join("\n")
  st = (await fake.request("setText", {text: simList, title: "여성일"})) as AppState
  lines = board(fake).lines
  assert.equal(lines.length, 6, "v1.3.0: 5 items + header = 6 rows → one screen")
  assert.equal(lines[0], "여성일 · ✓ 0/5 · 📝 0 · 🎙전체", "header: title + counts + mic (no indicator while it fits)")
  assert.equal(lines[5], "□ 3746 검진", "all 5 items on the first screen")

  // "3745 임신": dictated AND auto-checks 3745.
  await hear(fake, "3745 임신")
  st = await stateOf(fake)
  assert.equal(st.items[3]?.done, true, "dictated number auto-checks the checklist item")
  assert.equal(st.notes[0]?.text, "3745 임신")
  assert.equal(st.pages, 2, "5 items / 3 per page when the board is shared")
  lines = board(fake).lines
  assert.equal(lines[0], "여성일 · ✓ 1/5 · 📝 1 · 🎙전체")
  assert.equal(lines[1], "□ 0612 수정", "checklist top area")
  assert.equal(lines[3], "□ 0455 감정")
  assert.equal(lines[4], "📝 3745 임신", "dictation bottom area")
  assert.equal(lines.length, 5)

  await hear(fake, "4496 1646 sf")
  await hear(fake, "9104 임신")
  st = await stateOf(fake)
  lines = board(fake).lines
  assert.equal(lines.length, 7, "3 checklist + 3 notes + header = 7 rows → fits, no scroll")
  assert.equal(lines[0], "여성일 · ✓ 1/5 · 📝 3 · 🎙전체")
  assert.equal(lines[1], "□ 0612 수정", "checklist top area")
  assert.equal(lines[3], "□ 0455 감정")
  assert.equal(lines[4], "📝 3745 임신")
  assert.equal(lines[5], "📝 4496 1646 sf")
  assert.equal(lines[6], "📝 9104 임신")

  // 4 notes → the oldest of the 3-note window scrolls off.
  await hear(fake, "1234 공태 피지")
  st = await stateOf(fake)
  assert.equal(st.notesPages, 2, "4 notes / 3 per window = 2 windows")
  lines = board(fake).lines
  assert.equal(lines[0], "여성일 · ✓ 1/5 · 📝 4 · 🎙전체")
  assert.equal(lines[4], "📝 4496 1646 sf", "notes area keeps the newest 3 notes")
  assert.equal(lines[5], "📝 9104 임신")
  assert.equal(lines[6], "📝 1234 공태 피지")

  await hear(fake, "9070 무발정")
  st = await stateOf(fake)
  lines = board(fake).lines
  assert.equal(lines.length, 7)
  assert.equal(lines[4], "📝 9104 임신")
  assert.equal(lines[5], "📝 1234 공태 피지")
  assert.equal(lines[6], "📝 9070 무발정", "latest dictated line always at the bottom")

  // Swipe to checklist page 2 (items 4–5, 3 per page).
  fake.emit(fake.session.input.onTouch, {kind: "swipe_up"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.page, 1)
  lines = board(fake).lines
  assert.equal(lines.length, 6, "2 items + 3 notes + header = 6 rows → one screen")
  assert.equal(lines[0], "여성일 · ✓ 1/5 · 📝 5 · 🎙전체")
  assert.equal(lines[1], "✓ 3745 낭종")
  assert.equal(lines[2], "□ 3746 검진")
  assert.equal(lines[3], "📝 9104 임신")

  // "3746 완료" checks item 5 on the current page and records the line.
  await hear(fake, "3746 완료")
  st = await stateOf(fake)
  assert.equal(st.items[4]?.done, true)
  assert.equal(st.notes.length, 6)
  assert.equal(st.notes[5]?.text, "3746 완료")
  assert.equal(st.notesPage, 0)
  lines = board(fake).lines
  assert.equal(lines[2], "✓ 3746 검진", "last checklist row + newest notes together")
  assert.equal(lines[5], "📝 3746 완료")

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
  assert.equal(lines[0], "긴목록 · ✓ 0/7 · 📝 7 [1/2] · 🎙전체", "8 rows (long item wraps to 2) → 2 windows alongside the 3-note window")
  assert.equal(lines.some((l) => l.endsWith("…")), false, "v1.2.0: nothing is shortened with …")
  assert.ok(lines.slice(1).every((l) => emWidth(l) <= LINE_MAX_UNITS + 1e-9), "every wrapped row fits the 54-unit (Korean 27자) glasses row")
  assert.ok((lines[1] as string).startsWith("□ 가나다"), "long item row 1 starts with the check box")
  assert.equal(lines[2], "타파하", "v1.2.0: row 1 holds □ + 25자 (53 units), the remaining 3자 continue on the next row — nothing clipped")
  const newestNote = `📝 ${st.notes[st.notes.length - 1]?.text}`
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
  assert.equal(lines[0], "권영학 · ✓ 1/2 · 📝 7 · 🎙전체", "header: title + counts + mic (2 items + 3 notes = 5 rows)")
  assert.equal(lines[1], "✓ 0412 감정")
  assert.equal(lines[2], "□ 0520 수정")
  assert.equal(lines[3], "📝 9070 무발정", "latest 3 notes still below the checklist")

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
  assert.equal(lines[0], `📝 ${beforeRemove - 1} · 🎙전체`, "notes-only: count + mic (one page, no indicator)")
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

  // trigger: 기록 / 피클 start a farm record line; 메모 starts a separate memo (v1.6.0).
  await hear(fake, "기록 3745 1624")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 1)
  assert.equal(st.notes[0]?.text, "3745 1624", "기록 wake word stripped")
  assert.equal(st.items[3]?.done, true, "trigger line auto-checks the checklist number")

  await hear(fake, "메모, 9104 임신")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 1, "v1.6.0: 메모 … is NOT mixed into farm records (notes)")
  assert.equal(st.memos.length, 1, "v1.6.0: 메모, wake word + comma stripped → memo collection")
  assert.equal(st.memos[0]?.text, "9104 임신", "메모, wake word + comma stripped")

  await hear(fake, "기록: 4496 1646 sf")
  st = await stateOf(fake)
  assert.equal(st.notes[1]?.text, "4496 1646 sf", "기록: wake word + colon stripped")

  await hear(fake, "피클 1234 공태")
  st = await stateOf(fake)
  assert.equal(st.notes[2]?.text, "1234 공태", "피클 wake word stripped")

  // Wake word alone stores nothing.
  await hear(fake, "기록")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 3, "bare wake word stores nothing")
  assert.equal(st.memos.length, 1, "bare wake word adds no memo either")

  // trigger: checklist 완료/취소 works WITHOUT a wake word; only 완료 leaves a note.
  await hear(fake, "0455 완료")
  st = await stateOf(fake)
  assert.equal(st.items[2]?.done, true, "trigger: 완료 checks without a wake word")
  assert.equal(st.notes.length, 4, "완료 leaves one note")
  assert.equal(st.notes[3]?.text, "0455 완료")
  await hear(fake, "0455 취소")
  st = await stateOf(fake)
  assert.equal(st.items[2]?.done, false, "trigger: 취소 unchecks without a wake word")
  assert.equal(st.notes.length, 4, "취소 never stored")
  await hear(fake, "3746 체크")
  st = await stateOf(fake)
  assert.equal(st.items[4]?.done, true, "trigger: 체크 checks without a wake word")
  assert.equal(st.notes.length, 5)

  // Control commands still work in trigger mode and are never stored.
  await hear(fake, "방금 삭제")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 4, "방금 삭제 works in trigger mode")
  await hear(fake, "화면 숨겨")
  st = await stateOf(fake)
  assert.equal(st.visible, false, "화면 숨겨 works in trigger mode")
  await hear(fake, "화면 켜")
  st = await stateOf(fake)
  assert.equal(st.visible, true, "화면 켜 works in trigger mode")
  assert.equal(st.notes.length, 4, "control commands not stored")

  // 받아쓰기 꺼 / 켜 — any filter, never stored, header badge changes.
  await hear(fake, "받아쓰기 꺼")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, false, "받아쓰기 꺼 → dictation off")
  assert.equal(st.notes.length, 4, "받아쓰기 꺼 not stored")
  assert.match(board(fake).lines[0], /🎙꺼짐$/, "header badge shows 꺼짐")

  await hear(fake, "기록 3745 1624")
  await hear(fake, "메모 잠깐 메모")
  await hear(fake, "9104 임신")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 4, "dictation off → no notes")
  assert.equal(st.memos.length, 1, "dictation off → no memos either")
  await hear(fake, "0111 완료")
  st = await stateOf(fake)
  assert.equal(st.items[5]?.done, true, "checklist command still works when dictation is off")
  assert.equal(st.notes.length, 4, "no completion note while dictation is off")

  await hear(fake, "받아쓰기 켜")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, true, "받아쓰기 켜 → dictation on")
  assert.equal(st.notes.length, 4, "받아쓰기 켜 not stored")
  assert.match(board(fake).lines[0], /🎙대기$/, "header badge back to 대기 (trigger)")

  await hear(fake, "마이크 꺼")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, false, "마이크 꺼 → dictation off")
  assert.match(board(fake).lines[0], /🎙꺼짐$/)
  await hear(fake, "마이크 켜")
  st = await stateOf(fake)
  assert.equal(st.settings.dictateEnabled, true, "마이크 켜 → dictation on")
  assert.match(board(fake).lines[0], /🎙대기$/)

  // smart (v1.4.2 · v1.5.0 default): only 목적 명령어가 명확히 든 말만 듣는다 —
  // 기록 명령어, 감정, 수정, 처치 계열(처치·피지·주사·사이더·지엔), 비육, 분만, 일정. 
  // 업무 키워드만 있거나 숫자만 있는 말("8787 난산" · "0231 임신" · "3745 1624")은
  // 모두 걸러지고, v1.5.1부터는 안경 머리글에 아무것도 띄우지 않는다(폰에만 알림).
  st = (await fake.request("clearNotes", {})) as AppState
  st = (await fake.request("setSettings", {settings: {...st.settings, dictateEnabled: true, dictateFilter: "smart"}})) as AppState
  assert.match(board(fake).lines[0], /🎙자동$/, "header badge shows 자동 (smart)")
  const normalSmartHeader = board(fake).lines[0] as string

  await hear(fake, "안녕 오늘 점심 뭐 먹지")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 0, "smart: chit-chat ignored")
  assert.equal(board(fake).lines[0], normalSmartHeader, "v1.5.1: filtered chatter is NOT shown on the glasses header")
  assert.equal(st.scroll?.header, normalSmartHeader, "v1.5.1: phone preview keeps the normal header too")
  assert.equal(st.voiceFiltered?.text, "안녕 오늘 점심 뭐 먹지", "phone gets the filtered phrase")
  assert.match(st.lastVoice || "", /필터됨/, "phone hint says the filter dropped it")
  await expireVoiceFlashForTest()
  await fake.settled(20)
  assert.equal(board(fake).lines[0], normalSmartHeader, "header stays the normal count line")

  await hear(fake, "그냥 잡담이야")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 0, "smart: more chit-chat ignored")
  assert.equal(st.items[1]?.done, false, "smart: ignored speech does not touch the checklist")
  assert.equal(board(fake).lines[0], normalSmartHeader, "v1.5.1: chatter never reaches the glasses header")
  await expireVoiceFlashForTest()
  await fake.settled(20)

  // v1.4.2 — 기록·감정·수정 명령어가 없는 말은 업무 키워드·숫자가 있어도 모두 차단.
  const filteredLines = [
    "0231",
    "0231 임신",
    "3745 1624",
    "8787 난산",
    "9104 임신",
    "4496 1646 sf",
    "9010 무발정",
    "9021 치료",
    "9022 f",
    "에프",
    "3 7 4 5",
  ]
  for (const line of filteredLines) {
    await hear(fake, line)
    st = await stateOf(fake)
    assert.equal(st.notes.length, 0, `v1.4.2 smart: "${line}" has no 기록/감정/수정 command → filtered`)
    assert.equal(st.items[1]?.done, false, `v1.4.2 smart: "${line}" does not auto-check the checklist`)
    assert.equal(board(fake).lines[0], normalSmartHeader, `v1.5.1 smart: filtered line is not shown on the glasses: ${line}`)
    assert.equal(st.voiceFiltered?.text, shortLabelForTest(line), `phone still gets the filtered phrase: ${line}`)
    await expireVoiceFlashForTest()
    await fake.settled(20)
  }

  // 감정 명령은 들은 그대로 저장되고, 번호가 체크리스트와 맞으면 자동 체크된다.
  await hear(fake, "0231 감정 임신")
  st = await stateOf(fake)
  assert.equal(st.notes.length, 1, "v1.4.2 smart: 감정 command passes")
  assert.equal(st.notes[0]?.text, "0231 감정 임신")
  assert.equal(st.items[1]?.done, true, "smart: 감정 line auto-checks the matching checklist item")
  assert.equal(st.voiceFiltered ?? null, null, "a stored line clears the filtered hint")

  const smartLines = [
    "3745 수정 1624",
    "8787 감정 공태",
    "1234 분할 수정",
    "감정 1234 O",
    "수정 8787 1696",
    "3745 처치 피지",
    "8787 주사 지엔",
    "1234 비육",
    "5678 분만 암",
    "9020 재감정",
  ]
  for (const line of smartLines) await hear(fake, line)
  st = await stateOf(fake)
  assert.deepEqual(
    st.notes.map((n) => n.text),
    ["0231 감정 임신", ...smartLines],
    "v1.4.2/v1.5.0 smart: 감정·수정·처치·비육·분만 command lines pass as heard",
  )
  const smartCount = st.notes.length
  await hear(fake, "배고프다")
  await hear(fake, "화면")
  st = await stateOf(fake)
  assert.equal(st.notes.length, smartCount, "smart: more chit-chat ignored")

  // smart: checklist 완료 still works without a command word and leaves a note.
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

  // An unknown filter value from settings falls back to the default (smart).
  st = (await fake.request("setSettings", {
    settings: {...st.settings, dictateFilter: "bogus" as unknown as AppState["settings"]["dictateFilter"]},
  })) as AppState
  assert.equal(st.settings.dictateFilter, "smart", "invalid dictateFilter → smart (default)")
  assert.match(board(fake).lines[0], /🎙자동$/)

  const saved2 = JSON.parse(fake.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(saved2.settings.dictateFilter, "smart")
  assert.equal(saved2.settings.dictateEnabled, true)

  // Unit checks for the shared filter helper.
  assert.equal(filterDictation("기록 3745 1624", "trigger"), "3745 1624")
  assert.equal(filterDictation("메모, 9104 임신", "trigger"), "9104 임신")
  assert.equal(filterDictation("피클: 4496 1646 sf", "trigger"), "4496 1646 sf")
  assert.equal(filterDictation("3745 1624", "trigger"), null, "trigger blocks a line without a wake word")
  assert.equal(filterDictation("기록", "trigger"), null, "wake word alone → nothing")
  assert.equal(filterDictation("3 7 4 5", "smart"), null, "smart: a bare single number (even joined digits) is blocked")
  assert.equal(filterDictation("오늘 점심 뭐 먹지", "smart"), null)
  assert.equal(filterDictation("그냥 잡담", "all"), "그냥 잡담")
  assert.equal(filterDictation("3745", "smart"), null, "smart: bare single number with no context blocked")
  assert.equal(filterDictation("2026년에 만나자", "smart"), null, "smart: a year in chit-chat is not a cow number")
  assert.equal(filterDictation("응", "smart"), null, "smart: interjection blocked")
  assert.equal(filterDictation("그래", "smart"), null, "smart: interjection blocked")
  assert.equal(filterDictation("밥 먹었어", "smart"), null, "smart: daily talk blocked")
  assert.equal(filterDictation("오늘 날씨 좋네", "smart"), null, "smart: daily talk blocked")
  assert.equal(filterDictation("기록 낭종 생겼어", "smart"), "낭종 생겼어", "smart: wake word works and is stripped")
  assert.equal(isScheduleCommand("일정 내일 오후 3시 치과"), true, "isScheduleCommand: leading 일정")
  assert.equal(isScheduleCommand("내일 오후 3시 치과 일정"), true, "isScheduleCommand: trailing 일정")
  assert.equal(isScheduleCommand("내일 오후 3시 치과"), false, "isScheduleCommand: no 일정")
  assert.equal(formatScheduleNote("일정 내일 오후 3시 치과"), "📅 [일정] 내일 오후 3시 치과")
  assert.equal(formatScheduleNote("일정"), null, "formatScheduleNote: empty body → null")
  // v1.4.2 smart: 기록·감정·수정만 통과 — 업무 키워드만/숫자만 있는 말은 모두 차단.
  assert.equal(filterDictation("9104 임신", "smart"), null, "v1.4.2: farm keyword alone (임신) is filtered")
  assert.equal(filterDictation("f", "smart"), null, "v1.4.2: f alias alone is filtered")
  assert.equal(filterDictation("3745 1624", "smart"), null, "v1.4.2: two numbers alone are filtered")
  assert.equal(filterDictation("8787 난산", "smart"), null, "v1.4.2: number + 난산 without a command is filtered")
  assert.equal(filterDictation("3745 감정 임신", "smart"), "3745 감정 임신", "v1.4.2: 감정 command passes")
  assert.equal(filterDictation("8787 감정 공태", "smart"), "8787 감정 공태", "v1.4.2: 감정 command passes")
  assert.equal(filterDictation("감정 1234 O", "smart"), "감정 1234 O", "v1.4.2: 감정 command first passes")
  assert.equal(filterDictation("3745 수정 1624", "smart"), "3745 수정 1624", "v1.4.2: 수정 command passes")
  assert.equal(filterDictation("수정 8787 1696", "smart"), "수정 8787 1696", "v1.4.2: 수정 command first passes")
  assert.equal(filterDictation("1234 분할 수정", "smart"), "1234 분할 수정", "v1.4.2: 수정 command at the end passes")
  assert.equal(filterDictation("수정 있었어", "smart"), "수정 있었어", "v1.4.2: 수정 command without a number passes")
  assert.equal(filterDictation("3745 감정 임신", "trigger"), null, "trigger still needs a wake word")
  assert.equal(filterDictation("기록 3745 감정", "trigger"), "3745 감정", "trigger with 기록 + 감정 works")
  assert.equal(filterDictation("8787 난산", "all"), "8787 난산", "all still stores everything")
  // v1.5.0 smart additions: 처치 계열 · 비육 · 분만 · 일정.
  assert.equal(filterDictation("3745 처치 피지", "smart"), "3745 처치 피지", "v1.5.0: 처치 command passes")
  assert.equal(filterDictation("8787 주사 지엔", "smart"), "8787 주사 지엔", "v1.5.0: 주사·지엔 command passes")
  assert.equal(filterDictation("3745 피지", "smart"), "3745 피지", "v1.5.0: 피지 passes")
  assert.equal(filterDictation("3745 사이더", "smart"), "3745 사이더", "v1.5.0: 사이더 passes")
  assert.equal(filterDictation("1234 비육", "smart"), "1234 비육", "v1.5.0: 비육 passes")
  assert.equal(filterDictation("5678 분만 암", "smart"), "5678 분만 암", "v1.5.0: 분만 passes")
  assert.equal(filterDictation("일정 내일 오후 3시 치과", "smart"), "📅 [일정] 내일 오후 3시 치과", "v1.5.0: 일정 → 📅 [일정] note")
  assert.equal(filterDictation("12월 30일 7시 약속 일정", "smart"), "📅 [일정] 12월 30일 7시 약속", "v1.5.0: trailing 일정 is recognized too")
  assert.equal(filterDictation("기록 일정 내일 3시 약속", "trigger"), "📅 [일정] 내일 3시 약속", "trigger + 기록 + 일정")
  assert.equal(filterDictation("15일 후 7시 약속 일정 기록해줘", "smart"), "📅 [일정] 15일 후 7시 약속", "record command + trailing 일정")
  assert.equal(filterDictation("일정", "smart"), null, "일정 alone with no body is ignored")
  assert.equal(filterDictation("12월 30일 7시 약속", "smart"), null, "a date without 일정 is filtered")
  assert.equal(filterDictation("일정 내일 오후 3시 치과", "all"), "📅 [일정] 내일 오후 3시 치과", "all formats 일정 too")
  // v1.5.0 농장 [이름] 명령 (parseFarmCommand).
  assert.deepEqual(parseFarmCommand("농장 김창호"), {type: "set", farm: "김창호"}, "농장 [이름] → set")
  assert.deepEqual(parseFarmCommand("농장김창호"), {type: "set", farm: "김창호"}, "glued 농장김창호 → set")
  assert.deepEqual(parseFarmCommand("김창호 농장"), {type: "set", farm: "김창호"}, "trailing 농장 → set")
  assert.deepEqual(parseFarmCommand("기록 농장 김창호"), {type: "set", farm: "김창호"}, "기록 + 농장 [이름] → set")
  assert.deepEqual(parseFarmCommand("농장 김창호 기록해줘"), {type: "set", farm: "김창호"}, "농장 [이름] + 기록해줘 → set")
  assert.deepEqual(parseFarmCommand("농장 해제"), {type: "reset"}, "농장 해제 → reset")
  assert.deepEqual(parseFarmCommand("전체 농장"), {type: "reset"}, "전체 농장 → reset")
  assert.equal(parseFarmCommand("농장 4496"), null, "농장 + digits is not a farm command")
  assert.equal(parseFarmCommand("농장명 4496"), null, "농장명 … is not a farm command")
  assert.deepEqual(parseFarmCommand("농장 바꿔"), {type: "reset"}, "농장 바꿔 (no name) → reset")
  assert.equal(parseFarmCommand("3745 감정 임신"), null, "a normal note is not a farm command")
  // v1.4.0 record commands anywhere (앞·뒤·중간) — kept in trigger & smart & all.
  assert.equal(filterDictation("3745 임신 기록해줘", "smart"), "3745 임신", "trailing 기록해줘 stripped (smart)")
  assert.equal(filterDictation("3745 임신 기록해줘", "trigger"), "3745 임신", "trailing 기록해줘 stripped (trigger)")
  assert.equal(filterDictation("3745 임신 기록", "trigger"), "3745 임신", "trailing 기록 stripped")
  assert.equal(filterDictation("3745 임신 기록해", "smart"), "3745 임신", "trailing 기록해 stripped")
  assert.equal(filterDictation("3745 임신 기록하자", "smart"), "3745 임신", "trailing 기록하자 stripped")
  assert.equal(filterDictation("9104 임신 메모해", "smart"), "9104 임신", "trailing 메모해 stripped")
  assert.equal(filterDictation("9050 수정 저장해", "trigger"), "9050 수정", "trailing 저장해 stripped")
  assert.equal(filterDictation("3745 임신 기록 해 줘", "smart"), "3745 임신", "spaced 기록 해 줘 stripped")
  assert.equal(filterDictation("3745 기록 임신", "smart"), "3745 임신", "middle 기록 stripped")
  assert.equal(filterDictation("3745 임신 기록해줘", "all"), "3745 임신", "all strips the record command too")
  assert.equal(filterDictation("기록해줘", "smart"), null, "record command with no body → ignored")
  assert.equal(filterDictation("기록해줘", "trigger"), null, "record command with no body → ignored (trigger)")
  assert.equal(filterDictation("기록", "smart"), null, "bare record command → ignored")
  assert.equal(filterDictation("오늘 점심은 국밥이다", "all"), "오늘 점심은 국밥이다", "all keeps ordinary speech")
  assert.deepEqual(stripRecordCommands("3745 임신 기록해줘"), {text: "3745 임신", found: true, memo: false})
  assert.deepEqual(stripRecordCommands("안녕"), {text: "안녕", found: false, memo: false})
  // v1.6.0 — 메모 명령 (앞·뒤) → memo:true, body stripped.
  assert.deepEqual(stripRecordCommands("메모 우유 사기"), {text: "우유 사기", found: true, memo: true})
  assert.deepEqual(stripRecordCommands("우유 사기 메모해"), {text: "우유 사기", found: true, memo: true})
  assert.deepEqual(stripRecordCommands("매모 약국 들르기"), {text: "약국 들르기", found: true, memo: true})

  // v1.4.0 — 내비게이션/운전 안내 블랙리스트 + 단위 붙은 숫자 제외.
  const navLines = [
    "잠시 후 시속 60km 과속 신호 위반 단속 구간입니다",
    "약 400m 앞 시속 60km 고정형 이동식 단속 지점입니다",
    "과속 방지턱이 있습니다",
    "약 300m 앞 시속 60km 과속 구간입니다",
  ]
  for (const nav of navLines) {
    assert.equal(filterDictation(nav, "smart"), null, `smart blocks navigation chatter: ${nav}`)
    assert.equal(isNavigationChatter(nav), true)
  }
  assert.equal(isNavigationChatter("8787 난산"), false, "a farm note is not navigation chatter")
  assert.equal(filterDictation("우회전 후 직진입니다", "smart"), null, "turning guidance blocked")
  assert.equal(filterDictation("하이패스 톨게이트 진입입니다", "smart"), null, "toll guidance blocked")
  assert.equal(filterDictation("기록 8787 난산", "smart"), "8787 난산", "explicit wake word records even in smart")
  assert.equal(filterDictation("8787 난산", "smart"), null, "v1.4.2: number + 난산 without a command is filtered")
  assert.equal(filterDictation("400m 앞 3745 감정", "smart"), null, "navigation chatter is blocked even with 감정")
  assert.equal(filterDictation("일정 내일 3시 과속방지턱 앞", "smart"), null, "navigation chatter blocks 일정 too")
  assert.equal(
    filterDictation("8787 특이사항에 난산 기록해", "smart"),
    "8787 특이사항에 난산",
    "trailing 기록해 stripped; number + 난산 saved",
  )
  assert.equal(
    filterDictation("기록 400m 앞 시속 60km", "smart"),
    "400m 앞 시속 60km",
    "an explicit wake word overrides the navigation blacklist",
  )
  assert.equal(filterDictation("400m 앞 3745 임신", "smart"), null, "navigation chatter with a cow number is still blocked")
  assert.deepEqual(
    dictationNumbers("약 400m 앞 300m 60km 3분 10시 500원 2% 3745 임신"),
    ["3745"],
    "v1.4.0: numbers with m/km/분/시/원/% units are not cow numbers",
  )
  assert.deepEqual(dictationNumbers("8787 난산"), ["8787"], "a bare cow number before a word counts")
  assert.deepEqual(dictationNumbers("3745 1624"), ["3745", "1624"], "cow + KPN numbers both count")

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
  await hear(fake, "기록, 4496 1646 sf")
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
  assert.equal(st.visible, true, "v1.4.0: clearBoard keeps the screen visible")
  assert.equal(renderCalls(fake).length, rendersBefore2 + 1, "새로 시작 renders the idle board with the clear banner")
  let clearArgs = renderCalls(fake)[renderCalls(fake).length - 1]
  let clearFrame = clearArgs[0] as Frame
  assert.equal(clearFrame.length, 1, "board is one element")
  assert.equal(clearFrame[0]?.id, "board")
  assert.equal(
    (clearArgs[1] as {durationMs?: number} | undefined)?.durationMs,
    undefined,
    "v1.4.0: no durationMs banner — the idle board stays pinned after the clear",
  )
  let clearLines = board(fake).lines
  assert.equal(clearLines[0], "✓ 화면 비움 · 새로 시작", "v1.4.0: clear banner is shown as the idle-board header")
  assert.equal(clearLines[1], '🎙 대기 중 — "기록 …" 또는 개체번호로 시작', "idle line stays under the banner (screen never goes blank)")
  const savedClear = JSON.parse(fake.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(savedClear.items.length, 0, "cleared checklist saved in storage")
  assert.equal(savedClear.notes.length, 0, "cleared notes saved in storage")

  // v1.4.0 — after the 2s banner the idle board stays with its normal header.
  await expireVoiceFlashForTest()
  await fake.settled(20)
  assert.deepEqual(
    board(fake).lines,
    ["피클 G2 · 🎙대기", '🎙 대기 중 — "기록 …" 또는 개체번호로 시작'],
    "idle board remains after the clear banner expires",
  )

  // "화면 비워" / "전체 삭제" / "초기화" / "다 지워" — same clear, also with dictation OFF.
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
  assert.equal(board(fake).lines[0], "✓ 화면 비움 · 새로 시작")
  assert.equal(board(fake).lines[1], '🎙 대기 중 — "기록 …" 또는 개체번호로 시작')
  await expireVoiceFlashForTest()
  await fake.settled(20)

  st = (await fake.request("setText", {text: endList, title: "여성일"})) as AppState
  await hear(fake, "전체 삭제")
  st = await stateOf(fake)
  assert.equal(st.items.length, 0, "전체 삭제 clears the checklist")
  assert.equal(board(fake).lines[0], "✓ 화면 비움 · 새로 시작")
  await expireVoiceFlashForTest()
  await fake.settled(20)

  // v1.4.0 — "다 지워" / "다 지워줘" / "모두 지워" also match clearBoard.
  for (const phrase of ["다 지워", "다 지워줘", "모두 지워", "모두 지워줘", "다 지우", "전부 지워"]) {
    st = (await fake.request("setText", {text: endList, title: "여성일"})) as AppState
    assert.equal(st.items.length, 4)
    await hear(fake, phrase)
    st = await stateOf(fake)
    assert.equal(st.items.length, 0, `"${phrase}" clears the checklist (clearBoard)`)
    assert.equal(st.visible, true, `"${phrase}" keeps the screen visible`)
    assert.equal(board(fake).lines[0], "✓ 화면 비움 · 새로 시작", `"${phrase}" shows the clear banner on the idle board`)
    await expireVoiceFlashForTest()
    await fake.settled(20)
  }
  assert.equal(matchDictationCommand("다 지워"), "clearBoard")
  assert.equal(matchDictationCommand("다 지워줘"), "clearBoard")
  assert.equal(matchDictationCommand("모두 지워"), "clearBoard")
  assert.equal(matchDictationCommand("다 지워 줘"), "clearBoard")

  st = (await fake.request("setText", {text: endList, title: "여성일"})) as AppState
  await hear(fake, "초기화")
  st = await stateOf(fake)
  assert.equal(st.items.length, 0, "초기화 clears the checklist")
  assert.equal(st.notes.length, 0)
  await expireVoiceFlashForTest()
  await fake.settled(20)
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

  // "닫아" → 보드로 복귀 (보드는 비어 있어 대기 보드)
  await hear(fake, "닫아")
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, '"닫아" closes the history view')
  assert.deepEqual(board(fake).lines, ["피클 G2 · 🎙대기", '🎙 대기 중 — "기록 …" 또는 개체번호로 시작'], "back to the idle board")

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
  assert.equal(board(fake).lines[0], "가람목장 · ✓ 0/3 · 📝 0 · 🎙대기", "checklist board back on the glasses (title now fits)")

  // "이력 3157" + 안경 한 번 탭 → 닫기 (항목 체크 금지)
  await hear(fake, "이력 3157")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 2, '"이력 3157" → lookup')
  fake.emit(fake.session.input.onTouch, {kind: "single_tap"})
  await fake.settled(20)
  st = await stateOf(fake)
  assert.equal(st.history ?? null, null, "single tap closes the history view")
  assert.equal(st.items[0]?.done, false, "single tap while viewing history does not check an item")
  assert.equal(board(fake).lines[0], "가람목장 · ✓ 0/3 · 📝 0 · 🎙대기")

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

  // v1.4.1 — 음성인식 오인식 발음("조회"→"좋해")도 개체 이력 조회로 동작한다.
  await hear(fake, "8787 좋해")
  st = await stateOf(fake)
  assert.ok(st.history, '"8787 좋해" → lookup (v1.4.1 misheard 조회)')
  assert.equal(st.history?.n, "8787", '"8787 좋해" looks up 8787')
  assert.equal(st.history?.total, 0)
  assert.deepEqual(frameText(fake).lines, ["🐂 8787 · 이력", "🐂 8787 · 등록된 개체 없음", "(탭 = 목록 복귀)"], "misheard lookup renders the history overlay")
  await hear(fake, "닫아")
  await hear(fake, "좋해 3745")
  st = await stateOf(fake)
  assert.equal(st.history?.n, "3745", '"좋해 3745" → lookup 3745')
  assert.equal(st.notes.length, 0, "misheard lookup is not stored as a note")
  await hear(fake, "닫아")
  await hear(fake, "조희 4496")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 1, '"조희 4496" → lookup finds 4496')
  await hear(fake, "닫아")
  await hear(fake, "3745 조혜")
  st = await stateOf(fake)
  assert.equal(st.history?.n, "3745", '"3745 조혜" → lookup')
  await hear(fake, "닫아")
  await hear(fake, "이녁 4496")
  st = await stateOf(fake)
  assert.equal(st.history?.total, 1, '"이녁 4496" → lookup (misheard 이력)')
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
  // v1.4.1 — "조회" 오인식 발음(좋해·조해·조희·조혜·조에·조웨)과 "이력" 오인식(이녁·이려)도 명시적 조회
  for (const w of ["좋해", "조해", "조희", "조혜", "조에", "조웨", "조히"]) {
    assert.deepEqual(parseCowLookup(`8787 ${w}`), {number: "8787", farm: null, explicit: true}, `"8787 ${w}" → lookup (misheard 조회)`)
    assert.deepEqual(parseCowLookup(`${w} 3745`), {number: "3745", farm: null, explicit: true}, `"${w} 3745" → lookup (misheard 조회)`)
  }
  for (const w of ["이녁", "이려", "이렉"]) {
    assert.deepEqual(parseCowLookup(`${w} 3745`), {number: "3745", farm: null, explicit: true}, `"${w} 3745" → lookup (misheard 이력)`)
  }
  assert.deepEqual(parseCowLookup("검새 3745"), {number: "3745", farm: null, explicit: true}, "misheard 검색")
  assert.deepEqual(parseCowLookup("차자 3745"), {number: "3745", farm: null, explicit: true}, "misheard 찾아")
  assert.equal(parseCowLookup("3745 좋아해"), null, "일상어 좋아해 is NOT a lookup")
  assert.equal(parseCowLookup("좋아해 3745"), null, "좋아해 with a bare number is not a lookup")
  assert.equal(parseCowLookup("좋해"), null, "misheard word alone (no number) is not a lookup")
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
  assert.deepEqual(board(f2).lines.slice(1), ["📝 3745 임신"], "board back (notes-only)")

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
  const f3NotesBefore = ((await f3.request("getState", {})) as AppState).notes.length
  f3.hear("3745 완료")
  await f3.settled(20)
  s3 = (await f3.request("getState", {})) as AppState
  assert.ok((s3.voice?.lastAt || 0) > 0, "fallback stream delivers events (last receive time)")
  assert.equal(s3.voice?.lastText, "3745 완료")
  assert.equal(s3.voice?.lastFinal, true, "final utterance flagged as final")
  // v1.4.0: this bare "3745 완료" has no matching checklist item → smart filter
  // dropped it (v1.5.1: nothing is shown on the glasses; phone only).
  assert.equal(s3.notes.length, f3NotesBefore, "v1.4.0: smart drops a check command with no matching item")
  await expireVoiceFlashForTest()
  await f3.settled(20)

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

  // 17) v1.4.0 — 안경 머리글 음성 피드백(듣는 중 · 필터됨) · 📝 받아쓰기 구분 ·
  //     smart 기본 필터(v1.4.2 — 기록·감정·수정만 + 내비 차단 + 기록 명령어).
  const f4 = fakeSession<Channels>()
  f4.connect(true, "Even Realities G2")
  await startMiniapp(f4.session)
  await f4.settled(20)
  setCapabilities(f4, G2_CAPS)
  await f4.settled(20)
  await f4.request("clearAll", {})
  await f4.request("clearNotes", {})
  let s4 = (await f4.request("getState", {})) as AppState
  s4 = (await f4.request("setSettings", {
    settings: {...s4.settings, autoScroll: false, dictateFilter: "smart", dictateEnabled: true, voiceControl: true, screenRows: "auto"},
  })) as AppState
  assert.equal(s4.settings.dictateFilter, "smart", "v1.4.0: default/smart filter active")
  assert.deepEqual(
    board(f4).lines,
    ["피클 G2 · 🎙자동", '🎙 대기 중 — "기록 …" 또는 개체번호로 시작'],
    "v1.4.0: an empty board shows the idle board instead of a blank screen",
  )

  // 17a) v1.5.1 — 명령어 없는 중간 결과(interim)는 안경에 띄우지 않고 폰에만 표시한다.
  await hear(f4, "임신", false)
  assert.deepEqual(
    board(f4).lines,
    ["피클 G2 · 🎙자동", '🎙 대기 중 — "기록 …" 또는 개체번호로 시작'],
    "v1.5.1: chatter interim leaves the idle board untouched on the glasses",
  )
  s4 = await stateOf(f4)
  assert.match(s4.lastVoice || "", /🎙 듣는 중: 임신/, "phone still shows the interim text on 마지막 인식")
  assert.equal(s4.notes.length, 0, "interim never stores a note")
  assert.equal(s4.scroll?.kind, "board")
  // 받아쓰기로 저장될 말의 interim 만 안경 머리글에 바로 4초 보인다.
  await hear(f4, "3745 감정 임신", false)
  assert.deepEqual(
    board(f4).lines,
    ["🎙 3745 감정 임신", '🎙 대기 중 — "기록 …" 또는 개체번호로 시작'],
    "v1.5.1: dictation interim replaces the idle header (idle line stays underneath)",
  )
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 0, "interim never stores a note")
  await expireVoiceFlashForTest()
  await f4.settled(20)
  assert.deepEqual(
    board(f4).lines,
    ["피클 G2 · 🎙자동", '🎙 대기 중 — "기록 …" 또는 개체번호로 시작'],
    "the interim flash ends on the idle board (never blank)",
  )

  // 17b) v1.5.1 — 잡담 필터로 걸러진 말은 안경에 뜨지 않는다 (폰 받아쓰기 카드에만 알림).
  await hear(f4, "안녕하세요 테스트")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 0, "smart blocks a greeting")
  assert.deepEqual(
    board(f4).lines,
    ["피클 G2 · 🎙자동", '🎙 대기 중 — "기록 …" 또는 개체번호로 시작'],
    "v1.5.1: filtered greeting is NOT shown on the glasses board",
  )
  assert.equal(s4.voiceFiltered?.text, "안녕하세요 테스트", "phone gets the filtered phrase for the 1-tap switch")
  assert.match(s4.lastVoice || "", /필터됨/, "phone hint says the filter dropped it")
  await expireVoiceFlashForTest()
  await f4.settled(20)
  assert.deepEqual(
    board(f4).lines,
    ["피클 G2 · 🎙자동", '🎙 대기 중 — "기록 …" 또는 개체번호로 시작'],
    "the idle board stays as it was",
  )

  // 17c) 내비게이션 안내 음성은 3자리 숫자가 있어도 통째로 거른다.
  const navSpeak = [
    "잠시 후 시속 60km 과속 신호 위반 단속 구간입니다",
    "약 400m 앞 시속 60km 고정형 이동식 단속 지점입니다",
    "과속 방지턱이 있습니다",
    "약 300m 앞 시속 60km 과속 구간입니다",
  ]
  for (const nav of navSpeak) {
    await hear(f4, nav)
    s4 = await stateOf(f4)
    assert.equal(s4.notes.length, 0, `navigation announcement is filtered: ${nav}`)
    assert.equal(board(f4).lines[0], "피클 G2 · 🎙자동", "v1.5.1: filtered navigation is NOT shown on the glasses")
    await expireVoiceFlashForTest()
    await f4.settled(20)
  }

  // 17d) v1.4.2 — 기록·감정·수정만 통과: "8787 난산" · "3745 1624" 같은 말은 필터됨(안경에는 안 뜸),
  //      "8787 감정 임신" · "3745 수정 1624" · 기록 명령어가 든 말은 저장.
  await hear(f4, "8787 난산")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 0, 'v1.4.2: "8787 난산" has no 기록/감정/수정 command → filtered')
  assert.equal(board(f4).lines[0], "피클 G2 · 🎙자동", "v1.5.1: filtered line is not shown on the glasses header")
  assert.equal(s4.voiceFiltered?.text, "8787 난산", "phone still gets the filtered phrase")
  await expireVoiceFlashForTest()
  await f4.settled(20)

  await hear(f4, "3745 1624")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 0, "v1.4.2: two numbers alone are filtered")
  assert.equal(board(f4).lines[0], "피클 G2 · 🎙자동", "v1.5.1: two bare numbers are not shown on the glasses")
  await expireVoiceFlashForTest()
  await f4.settled(20)

  await hear(f4, "8787 감정 임신")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 1, 'v1.4.2: "8787 감정 임신" passes the smart filter')
  assert.equal(s4.notes[0]?.text, "8787 감정 임신")
  let f4lines = board(f4).lines
  assert.equal(f4lines[0], "📝 1 · 🎙자동", "normal notes-only header (📝 count) after saving")
  assert.equal(f4lines[1], "📝 8787 감정 임신", "the dictated line is a 📝 row")

  await hear(f4, "8787 특이사항에 난산 기록해")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 2, "trailing 기록해 passes smart and is stored")
  assert.equal(s4.notes[1]?.text, "8787 특이사항에 난산", "trailing 기록해 is stripped from the stored line")
  assert.equal(board(f4).lines[2], "📝 8787 특이사항에 난산")

  await hear(f4, "3745 수정 1624")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 3, "v1.4.2: 수정 command passes smart")
  assert.equal(s4.notes[2]?.text, "3745 수정 1624")

  await hear(f4, "기록 8787 난산")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 4, "explicit 기록 wake word passes smart")
  assert.equal(s4.notes[3]?.text, "8787 난산", "leading 기록 is stripped")

  // 17e) 체크리스트(긴 항목이 줄바꿈됨) + 받아쓰기 동시 표시에서도 새 메모가 바로 보인다.
  const longRow = "가나다라마바사아자차카타파하가나다라마바사아자차카타파하"
  const mixList = [longRow, longRow, "0231 낭종", "0455 감정"].join("\n")
  s4 = (await f4.request("setText", {text: mixList, title: "여성일"})) as AppState
  assert.equal(s4.items.length, 4)
  await hear(f4, "0231 낭종 기록해줘")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 5)
  assert.equal(s4.notes[4]?.text, "0231 낭종", "trailing 기록해줘 stripped; number + 낭종 kept")
  assert.equal(s4.items[2]?.done, true, "the dictated number auto-checks the checklist item")
  assert.equal(s4.scroll?.overflow, true, "wrapped checklist + notes exceed one screen")
  assert.equal(s4.scroll?.row, s4.scroll?.rows ? (s4.scroll?.rows || 0) - (s4.scroll?.viewport || 0) : -1, "scroll snapped to the bottom window")
  const vis4 = s4.scroll?.visible || []
  assert.equal(vis4[vis4.length - 1], "📝 0231 낭종", "v1.4.0: the newly dictated 📝 line is in the visible window right away")
  assert.ok(vis4.some((l) => l.startsWith("📝 ")), "notes are clearly marked with 📝")
  f4lines = board(f4).lines
  assert.equal(f4lines[f4lines.length - 1], "📝 0231 낭종")
  assert.match(f4lines[0] as string, /여성일 · ✓ 1\/4 · 📝 5/)

  // 17f) v1.5.1 — 안경 머리글에는 받아쓰기로 저장될 말만 미리 보여 준다.
  //      명령어 없는 "0231" 은 안경에 표시하지 않고, 감정 명령 interim 만 🎙 로 뜬다.
  const beforeInterimHeader = board(f4).lines[0] as string
  await hear(f4, "0231", false)
  f4lines = board(f4).lines
  assert.equal(f4lines[0], beforeInterimHeader, "v1.5.1: bare-number interim is NOT shown on the glasses")
  assert.equal(f4lines[1]?.startsWith("□ 가나다"), true, "body rows stay on screen during interim")
  s4 = await stateOf(f4)
  assert.match(s4.lastVoice || "", /🎙 듣는 중: 0231/, "phone still shows the interim on 마지막 인식")
  await hear(f4, "3745 감정 임신", false)
  f4lines = board(f4).lines
  assert.equal(f4lines[0], "🎙 3745 감정 임신", "v1.5.1: interim that will be dictated IS previewed in the header")
  assert.equal(f4lines[1]?.startsWith("□ 가나다"), true, "body rows stay on screen during the dictation preview")
  // 받아쓰기 미리보기가 떠 있을 때 잡담 interim 이 들어오면 미리보기만 지운다.
  await hear(f4, "밥 먹었어", false)
  assert.equal(board(f4).lines[0], beforeInterimHeader, "v1.5.1: a chatter interim clears the dictation preview")
  await expireVoiceFlashForTest()
  await f4.settled(20)
  assert.equal(board(f4).lines[0], beforeInterimHeader, "normal header returns after the interim flash expires")

  // 17g) v1.5.1 — 필터된 잡담은 안경 머리글에 3초 뜨지 않고 본문도 그대로.
  await hear(f4, "오늘 날씨 좋네")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 5, "daily talk is not stored")
  f4lines = board(f4).lines
  assert.equal(f4lines[0], beforeInterimHeader, "v1.5.1: filtered speech is NOT shown on the glasses header")
  assert.equal(f4lines.length, 7, "body rows unchanged (header + 6-row window)")
  assert.equal(s4.voiceFiltered?.text, "오늘 날씨 좋네", "phone still gets the filtered phrase")
  assert.match(s4.lastVoice || "", /필터됨/, "phone hint says the filter dropped it")
  await expireVoiceFlashForTest()
  await f4.settled(20)
  assert.equal(board(f4).lines[0], beforeInterimHeader)

  // 17h) 🎙 전부 받아쓰기(all)로 바꾸면 같은 말도 저장된다.
  s4 = (await f4.request("setSettings", {settings: {...s4.settings, dictateFilter: "all"}})) as AppState
  await hear(f4, "오늘 날씨 좋네")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 6, "all stores the same utterance")
  assert.equal(s4.notes[5]?.text, "오늘 날씨 좋네")
  assert.equal(board(f4).lines[board(f4).lines.length - 1], "📝 오늘 날씨 좋네")

  // 17i) 호출어(trigger) 필터에서도 끝에 붙은 기록 명령어는 저장된다.
  s4 = (await f4.request("setSettings", {settings: {...s4.settings, dictateFilter: "trigger"}})) as AppState
  await hear(f4, "9104 임신 기록해줘")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 7, "trigger accepts a trailing 기록해줘")
  assert.equal(s4.notes[6]?.text, "9104 임신")

  // 17j) "다 지워" → 대기 보드 → 새 받아쓰기·명령 즉시 다시 표시 (v1.4.0 버그 수정 확인).
  s4 = (await f4.request("setSettings", {settings: {...s4.settings, dictateFilter: "smart"}})) as AppState
  await hear(f4, "다 지워")
  s4 = await stateOf(f4)
  assert.equal(s4.items.length, 0, "다 지워 clears the checklist")
  assert.equal(s4.notes.length, 0, "다 지워 clears the notes")
  assert.equal(s4.visible, true, "다 지워 keeps state.visible = true")
  let cl4 = board(f4).lines
  assert.equal(cl4[0], "✓ 화면 비움 · 새로 시작", "clear banner on the idle-board header")
  assert.equal(cl4[1], '🎙 대기 중 — "기록 …" 또는 개체번호로 시작', "idle line stays under the banner")
  await expireVoiceFlashForTest()
  await f4.settled(20)
  cl4 = board(f4).lines
  assert.equal(cl4[0], "피클 G2 · 🎙자동", "idle board stays after the clear banner (screen is not blank)")
  assert.equal(cl4[1], '🎙 대기 중 — "기록 …" 또는 개체번호로 시작')

  // New dictation after the clear → a fresh render goes out, without ifDisplayToken.
  const rendersBeforeNew = renderCalls(f4).length
  await hear(f4, "8721 감정 임신")
  s4 = await stateOf(f4)
  assert.equal(s4.notes.length, 1, "new dictation after clearBoard is stored")
  assert.equal(s4.notes[0]?.text, "8721 감정 임신")
  assert.ok(renderCalls(f4).length > rendersBeforeNew, "a new render() call is made after clearBoard + new dictation")
  const newArgs = renderCalls(f4)[renderCalls(f4).length - 1]
  assert.equal(
    (newArgs[1] as {ifDisplayToken?: string} | undefined)?.ifDisplayToken,
    undefined,
    "active sync renders never pass ifDisplayToken (they take the display fresh)",
  )
  cl4 = board(f4).lines
  assert.equal(cl4[0], "📝 1 · 🎙자동", "board header is back with the new note count")
  assert.equal(cl4[1], "📝 8721 감정 임신", "new note is shown on the glasses right away")
  assert.equal((s4.scroll?.visible || [])[0], "📝 8721 감정 임신", "phone preview shows the new note too")

  // Only an explicit "화면 숨겨" clears the display completely; "화면 켜" brings the idle board back.
  await hear(f4, "화면 숨겨")
  assert.deepEqual(lastFrame(f4), [], "only 화면 숨겨 (visible=false) renders an empty frame")
  await hear(f4, "화면 켜")
  s4 = await stateOf(f4)
  assert.equal(s4.visible, true, "screen visible again after 화면 켜")
  cl4 = board(f4).lines
  assert.equal(cl4[0], "📝 1 · 🎙자동", "the stored note is back on the glasses after 화면 켜")
  assert.equal(cl4[1], "📝 8721 감정 임신")

  // 17k) v1.4.0 — v1.3.0 저장값(기본 trigger)은 한 번만 smart로 옮기고, 이후 사용자가 고른 trigger는 유지.
  const oldStored = {...s4, settings: {...s4.settings, dictateFilter: "trigger"}}
  const f5 = fakeSession<Channels>({storage: {"pickleG2.state.v1": JSON.stringify(oldStored)}})
  f5.connect(true, "Even Realities G2")
  await startMiniapp(f5.session)
  await f5.settled(20)
  let s5 = (await f5.request("getState", {})) as AppState
  assert.equal(s5.settings.dictateFilter, "smart", "v1.4.0: stored v1.3.0 default trigger migrates once to smart")
  s5 = (await f5.request("setSettings", {settings: {...s5.settings, dictateFilter: "trigger"}})) as AppState
  assert.equal(s5.settings.dictateFilter, "trigger", "user can still pick trigger")
  await startMiniapp(f5.session)
  await f5.settled(20)
  s5 = (await f5.request("getState", {})) as AppState
  assert.equal(s5.settings.dictateFilter, "trigger", "after the one-time migration an explicit trigger choice is kept")

  // 18) v1.5.0 — smart 명령어 확장: 처치 계열(처치·피지·주사·사이더·지엔) · 비육 · 분만 · 일정 ·
  //     농장 [이름](활성 농장 — 메모 구분선·머리글 🏠·조회 우선 매칭) · 농장 해제/전체 농장.
  const f6 = fakeSession<Channels>()
  f6.connect(true, "Even Realities G2")
  await startMiniapp(f6.session)
  await f6.settled(20)
  setCapabilities(f6, G2_CAPS)
  await f6.settled(20)
  await f6.request("clearAll", {})
  await f6.request("clearNotes", {})
  let s6 = (await f6.request("loadCowDb", {text: JSON.stringify(dbDoc)})) as AppState
  assert.equal(s6.cowDb?.count, 6, "v1.5.0: cow DB loaded")
  s6 = (await f6.request("setSettings", {
    settings: {...s6.settings, autoScroll: false, dictateFilter: "smart", dictateEnabled: true, voiceControl: true, screenRows: "auto"},
  })) as AppState
  assert.equal(s6.activeFarm ?? null, null, "v1.5.0: no active farm at first")

  // 18a) 처치 계열 · 비육 · 분만 · 일정 명령이 저장된다.
  await hear(f6, "3745 처치 피지")
  await hear(f6, "8787 주사 지엔")
  await hear(f6, "1234 비육")
  await hear(f6, "5678 분만 암")
  await hear(f6, "일정 내일 오후 3시 치과")
  await hear(f6, "12월 30일 7시 약속 일정")
  s6 = await stateOf(f6)
  assert.deepEqual(
    s6.notes.map((n) => n.text),
    ["3745 처치 피지", "8787 주사 지엔", "1234 비육", "5678 분만 암", "📅 [일정] 내일 오후 3시 치과", "📅 [일정] 12월 30일 7시 약속"],
    "v1.5.0: 처치·비육·분만·일정 command notes are saved",
  )
  // 명령어가 없는 업무 키워드·숫자만 있는 말은 여전히 걸러진다.
  await hear(f6, "8787 난산")
  await hear(f6, "3745 1624")
  s6 = await stateOf(f6)
  assert.equal(s6.notes.length, 6, "v1.5.0: without a command word the smart filter drops it")
  await expireVoiceFlashForTest()
  await f6.settled(20)
  assert.equal(board(f6).lines[0], "📝 6 · 🎙자동", "notes-only header after the filtered line")

  // 18b) "농장 나래" → 활성 농장 설정 + 메모 구분선 + 머리글 🏠 표시.
  await hear(f6, "농장 나래")
  s6 = await stateOf(f6)
  assert.equal(s6.activeFarm, "나래", "v1.5.0: 농장 [이름] sets the active farm")
  assert.equal(s6.notes[s6.notes.length - 1]?.text, "=== 나래 ===", "v1.5.0: a === 농장 === separator note is added")
  assert.match(s6.lastVoice || "", /나래/, "lastVoice reports the active farm")
  let f6lines = board(f6).lines
  assert.match(f6lines[0] as string, /🏠나래/, "v1.5.0: glasses header shows the active farm")
  assert.equal(f6lines[f6lines.length - 1], "📝 === 나래 ===", "separator note is a 📝 row")

  // 18c) 농장을 안 붙인 조회는 활성 농장을 우선 매칭한다 — 3157 은 두 농장에 있지만 나래목장만.
  await hear(f6, "3157 조회")
  s6 = await stateOf(f6)
  assert.equal(s6.history?.total, 1, "v1.5.0: lookup prefers the active farm")
  assert.equal(s6.history?.matches[0]?.f, "나래목장")
  assert.equal(s6.history?.farm, "나래")
  assert.deepEqual(
    frameText(f6).lines.slice(0, 2),
    ["🐂 3157 · 나래 · 이력", "🐂 3157 · 나래목장 (2202-3157-2)"],
    "v1.5.0: active-farm lookup shows only that farm's cow",
  )

  // "3157번" 도 활성 농장 우선.
  await hear(f6, "3157번")
  s6 = await stateOf(f6)
  assert.equal(s6.history?.total, 1, "v1.5.0: '3157번' lookup also prefers the active farm")
  assert.equal(s6.history?.matches[0]?.f, "나래목장")

  // 18d) 활성 농장에 없는 번호는 전체 농장으로 폴백한다 — 4496 은 다솜목장에만.
  await hear(f6, "4496 조회")
  s6 = await stateOf(f6)
  assert.equal(s6.history?.total, 1, "v1.5.0: falls back to all farms when the active farm has no match")
  assert.equal(s6.history?.matches[0]?.f, "다솜목장")
  assert.equal(s6.history?.farm ?? null, null, "active-farm fallback has no farm filter in the header")

  // 18e) 폰 UI 조회(lookupCow)도 활성 농장을 우선 매칭한다.
  s6 = (await f6.request("lookupCow", {query: "3157"})) as AppState
  assert.equal(s6.history?.total, 1, "v1.5.0: phone lookupCow prefers the active farm")
  assert.equal(s6.history?.matches[0]?.f, "나래목장")
  s6 = (await f6.request("closeHistory", {})) as AppState

  // 18f) "농장 해제" / "전체 농장" → 활성 농장 초기화 + 구분선.
  await hear(f6, "농장 해제")
  s6 = await stateOf(f6)
  assert.equal(s6.activeFarm ?? null, null, "v1.5.0: 농장 해제 clears the active farm")
  assert.equal(s6.notes[s6.notes.length - 1]?.text, "=== 전체 농장 ===", "reset adds a === 전체 농장 === separator")

  await hear(f6, "3157 조회")
  s6 = await stateOf(f6)
  assert.equal(s6.history?.total, 2, "after 해제 a lookup matches every farm again")
  await hear(f6, "닫아")
  await f6.settled(20)

  // "전체 농장" 도 같은 초기화 명령.
  await hear(f6, "농장 나래")
  s6 = await stateOf(f6)
  assert.equal(s6.activeFarm, "나래")
  await hear(f6, "전체 농장")
  s6 = await stateOf(f6)
  assert.equal(s6.activeFarm ?? null, null, "v1.5.0: 전체 농장 resets the active farm")
  assert.equal((board(f6).lines[0] as string).indexOf("🏠"), -1, "v1.5.0: header 🏠 tag disappears after reset")

  // 18g) 활성 농장은 저장되고, "다 지워"(새로 시작)는 상태를 비운다.
  await hear(f6, "농장 나래")
  s6 = await stateOf(f6)
  assert.equal(s6.activeFarm, "나래")
  const saved6 = JSON.parse(f6.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(saved6.activeFarm, "나래", "v1.5.0: activeFarm is persisted in storage")
  await hear(f6, "다 지워")
  s6 = await stateOf(f6)
  assert.equal(s6.activeFarm ?? null, null, "v1.5.0: 다 지워 resets the active farm")
  await expireVoiceFlashForTest()
  await f6.settled(20)

  stopTimersForTest()

  // 19) v1.5.1 — 안경에는 잡담을 표시하지 않고, 받아쓰기로 저장될 말만 보여 준다.
  //     (듣는 중 interim 도 필터를 통과하는 말만 🎙 로 미리 보이고, 걸러지는 말은 안경 렌더 자체를 하지 않는다.)
  const f7 = fakeSession<Channels>()
  f7.connect(true, "Even Realities G2")
  await startMiniapp(f7.session)
  await f7.settled(20)
  setCapabilities(f7, G2_CAPS)
  await f7.settled(20)
  await f7.request("clearAll", {})
  await f7.request("clearNotes", {})
  await f7.request("setText", {text: "0612 수정\n0231 낭종", title: "여성일"})
  let s7 = (await f7.request("getState", {})) as AppState
  s7 = (await f7.request("setSettings", {
    settings: {...s7.settings, autoScroll: false, dictateFilter: "smart", dictateEnabled: true, voiceControl: true, screenRows: "auto"},
  })) as AppState
  let h7 = board(f7).lines[0] as string
  assert.equal(h7, "여성일 · ✓ 0/2 · 📝 0 · 🎙자동", "v1.5.1: checklist header before any speech")

  // 19a) 잡담 interim → 안경은 그대로 (render 호출 없음), 폰에만 듣는 중 표시.
  let renders7 = renderCalls(f7).length
  await hear(f7, "안녕 오늘 날씨 좋지", false)
  assert.equal(renderCalls(f7).length, renders7, "v1.5.1: chatter interim does not even re-render the glasses")
  assert.equal(board(f7).lines[0], h7, "v1.5.1: chatter interim never reaches the glasses header")
  s7 = await stateOf(f7)
  assert.match(s7.lastVoice || "", /🎙 듣는 중: 안녕 오늘 날씨 좋지/, "phone still shows the interim text")
  assert.equal(s7.voice?.lastFinal, false, "interim flagged as not final")

  // 19b) 받아쓰기로 저장될 말의 interim → 🎙 로 미리 보기 (기록 명령어는 지운 본문).
  await hear(f7, "기록 8787 난산", false)
  assert.equal(board(f7).lines[0], "🎙 8787 난산", "v1.5.1: dictation interim previews the stripped body")
  assert.equal(board(f7).lines.length, 3, "preview replaces only the header; checklist rows stay")
  // 최종 발화가 저장되면 미리보기 대신 📝 줄이 맨 아래에 보인다.
  await hear(f7, "기록 8787 난산")
  s7 = await stateOf(f7)
  assert.equal(s7.notes.length, 1, "the same utterance as final is stored")
  assert.equal(s7.notes[0]?.text, "8787 난산")
  h7 = board(f7).lines[0] as string
  assert.match(h7, /^여성일 · ✓ 0\/2 · 📝 1/, "normal header returns after the line is saved")
  assert.equal(board(f7).lines[board(f7).lines.length - 1], "📝 8787 난산", "saved dictation line is shown as 📝")

  // 19c) 걸러지는 최종 발화(잡담·업무 키워드만·숫자만) → 안경 렌더 없음, 폰에만 필터됨.
  for (const chatter of ["밥 먹었어", "8787 난산", "3745 1624", "오늘 날씨 좋네"]) {
    renders7 = renderCalls(f7).length
    await hear(f7, chatter)
    assert.equal(renderCalls(f7).length, renders7, `v1.5.1: filtered final does not re-render the glasses: ${chatter}`)
    assert.equal(board(f7).lines[0], h7, `v1.5.1: filtered final is not shown on the glasses: ${chatter}`)
    s7 = await stateOf(f7)
    assert.equal(s7.notes.length, 1, `v1.5.1: "${chatter}" is not stored`)
    assert.equal(s7.voiceFiltered?.text, shortLabelForTest(chatter), `phone gets the filtered phrase: ${chatter}`)
    assert.match(s7.lastVoice || "", /필터됨/, "phone hint says the filter dropped it")
  }
  assert.equal(JSON.stringify(board(f7).lines).includes("필터됨"), false, "v1.5.1: no 필터됨 text ever on the glasses")

  // 19d) 제어 명령·조회 interim 은 받아쓰기가 아니라 안경에 미리 띄우지 않는다.
  renders7 = renderCalls(f7).length
  await hear(f7, "화면 켜", false)
  await hear(f7, "조회 3745", false)
  assert.equal(renderCalls(f7).length, renders7, "v1.5.1: control/lookup interim does not flash on the glasses")
  assert.equal(board(f7).lines[0], h7)

  // 19e) trigger 필터에서는 호출어로 시작한 interim 만 미리 보인다.
  s7 = (await f7.request("setSettings", {settings: {...s7.settings, dictateFilter: "trigger"}})) as AppState
  h7 = board(f7).lines[0] as string
  renders7 = renderCalls(f7).length
  await hear(f7, "3745 1624", false)
  assert.equal(renderCalls(f7).length, renders7, "v1.5.1 trigger: interim without a wake word is not shown")
  await hear(f7, "기록 3745 1624", false)
  assert.equal(board(f7).lines[0], "🎙 3745 1624", "v1.5.1 trigger: wake-word interim previews the body")
  await expireVoiceFlashForTest()
  await f7.settled(20)
  assert.equal(board(f7).lines[0], h7)

  // 19f) 받아쓰기 꺼짐 → 어떤 interim 도 안경에 띄우지 않는다.
  await hear(f7, "받아쓰기 꺼")
  s7 = await stateOf(f7)
  assert.equal(s7.settings.dictateEnabled, false)
  h7 = board(f7).lines[0] as string
  renders7 = renderCalls(f7).length
  await hear(f7, "3745 감정 임신", false)
  assert.equal(renderCalls(f7).length, renders7, "v1.5.1: dictation off → no interim preview on the glasses")
  assert.equal(board(f7).lines[0], h7)
  await hear(f7, "받아쓰기 켜")
  s7 = await stateOf(f7)
  assert.equal(s7.settings.dictateEnabled, true, "dictation back on")

  // 19g) 🎙 전부 받아쓰기(all)에서는 모든 말이 받아쓰기 대상이므로 interim 도 보인다.
  s7 = (await f7.request("setSettings", {settings: {...s7.settings, dictateFilter: "all"}})) as AppState
  h7 = board(f7).lines[0] as string
  await hear(f7, "오늘 점심은 국밥", false)
  assert.equal(board(f7).lines[0], "🎙 오늘 점심은 국밥", "v1.5.1 all: everything is dictated, so interim is previewed")
  await expireVoiceFlashForTest()
  await f7.settled(20)
  assert.equal(board(f7).lines[0], h7)

  stopTimersForTest()

  // 20) v1.6.0 — "메모 …" 전용 메모 모음(state.memos) · 📝 현장 기록 모음(state.notes) 분리 · 🔍 조회 내역(state.lookupHistory).
  // Unit checks for classifyDictation / isMemoCommand.
  assert.deepEqual(classifyDictation("메모 우유 사기", "smart"), {kind: "memo", text: "우유 사기"}, "v1.6.0: 메모 … → memo kind, prefix stripped")
  assert.deepEqual(classifyDictation("메모, 9104 임신", "trigger"), {kind: "memo", text: "9104 임신"}, "v1.6.0: 메모, + comma stripped (trigger)")
  assert.deepEqual(classifyDictation("9104 임신 메모해", "smart"), {kind: "memo", text: "9104 임신"}, "v1.6.0: trailing 메모해 → memo")
  assert.deepEqual(classifyDictation("매모 약국 들르기", "smart"), {kind: "memo", text: "약국 들르기"}, "v1.6.0: STT variant 매모 → memo")
  assert.deepEqual(classifyDictation("메모 3745 감정 임신", "smart"), {kind: "memo", text: "3745 감정 임신"}, "v1.6.0: 메모 command wins even if the body has a farm keyword")
  assert.equal(classifyDictation("메모", "smart"), null, "v1.6.0: bare 메모 with no body is ignored")
  assert.equal(classifyDictation("메모해줘", "smart"), null, "v1.6.0: 메모해줘 with no body is ignored")
  assert.equal(classifyDictation("오늘 날씨 좋네", "smart"), null, "v1.6.0: chatter still filtered")
  assert.deepEqual(classifyDictation("기록 3745 임신", "smart"), {kind: "record", text: "3745 임신"}, "v1.6.0: 기록 → farm record")
  assert.deepEqual(classifyDictation("피클 4496 1646", "smart"), {kind: "record", text: "4496 1646"}, "v1.6.0: 피클 → farm record")
  assert.deepEqual(classifyDictation("3745 감정 임신", "smart"), {kind: "record", text: "3745 감정 임신"}, "v1.6.0: 감정 → farm record")
  assert.deepEqual(classifyDictation("일정 내일 3시 치과", "smart"), {kind: "record", text: "📅 [일정] 내일 3시 치과"}, "v1.6.0: 일정 → farm record with 📅")
  assert.deepEqual(classifyDictation("3745 처치 피지", "smart"), {kind: "record", text: "3745 처치 피지"}, "v1.6.0: 처치 → farm record")
  assert.equal(isMemoCommand("메모 우유 사기"), true)
  assert.equal(isMemoCommand("우유 사기 메모해"), true)
  assert.equal(isMemoCommand("기록 우유 사기"), false, "기록 is not a memo command")
  assert.equal(isMemoCommand("메모"), false, "bare 메모 has no body")

  const f8 = fakeSession<Channels>()
  f8.connect(true, "Even Realities G2")
  await startMiniapp(f8.session)
  await f8.settled(20)
  setCapabilities(f8, G2_CAPS)
  await f8.settled(20)
  await f8.request("clearAll", {})
  await f8.request("clearNotes", {})
  await f8.request("clearMemos", {})
  await f8.request("clearLookups", {})
  let s8 = (await f8.request("setText", {text: "3745 수정\n0612 수정", title: "여성일"})) as AppState
  s8 = (await f8.request("setSettings", {
    settings: {...s8.settings, autoScroll: false, dictateFilter: "smart", dictateEnabled: true, voiceControl: true, screenRows: "auto"},
  })) as AppState
  assert.equal(s8.memos.length, 0, "v1.6.0: memo collection starts empty")
  assert.equal(s8.lookupHistory.length, 0, "v1.6.0: lookup log starts empty")
  let h8 = board(f8).lines[0] as string
  assert.equal(h8, "여성일 · ✓ 0/2 · 📝 0 · 🎙자동", "v1.6.0: header before any memo")

  // 20a) 메모 interim → 안경 머리글에 🎙 메모: … 로 미리 보기 (아직 저장 안 함)
  let renders8 = renderCalls(f8).length
  await hear(f8, "메모 약국 들르기", false)
  assert.equal(renderCalls(f8).length, renders8 + 1, "v1.6.0: memo interim renders the glasses preview")
  assert.equal(board(f8).lines[0], "🎙 메모: 약국 들르기", "v1.6.0: memo interim previews as 🎙 메모: …")
  assert.equal(board(f8).lines.length, 3, "preview replaces only the header; checklist rows stay")
  s8 = await stateOf(f8)
  assert.equal(s8.memos.length, 0, "v1.6.0: interim memo is not stored yet")

  // 20b) 메모 final → state.memos 에만 저장, notes 미섞임, 안경 맨 아래 🗒 줄 + 머리글 🗒 1
  await hear(f8, "메모 약국 들르기")
  s8 = await stateOf(f8)
  assert.equal(s8.memos.length, 1, "v1.6.0: final memo is stored in state.memos")
  assert.equal(s8.memos[0]?.text, "약국 들르기", "v1.6.0: 메모 prefix stripped")
  assert.equal(s8.notes.length, 0, "v1.6.0: memo is NOT mixed into farm records (notes)")
  assert.equal(s8.items[0]?.done, false, "v1.6.0: memo does not auto-check the checklist")
  let lines8 = board(f8).lines
  assert.equal(lines8[0], "여성일 · ✓ 0/2 · 📝 0 · 🗒 1 · 🎙자동", "v1.6.0: header shows the 🗒 memo count")
  assert.equal(lines8[lines8.length - 1], "🗒 약국 들르기", "v1.6.0: saved memo row is 🗒 …")
  assert.match(s8.lastVoice || "", /메모/, "v1.6.0: phone feedback names the memo")

  // 20c) 메모 가족(앞·뒤·매모) 모두 메모 모음으로, 번호가 있어도 체크리스트 자동 체크 없음
  await hear(f8, "메모, 3745 임신 소독약")
  s8 = await stateOf(f8)
  assert.equal(s8.memos.length, 2, "v1.6.0: 메모, + comma form stores a memo")
  assert.equal(s8.memos[1]?.text, "3745 임신 소독약")
  assert.equal(s8.items[0]?.done, false, "v1.6.0: memo with a checklist number never auto-checks")
  assert.equal(s8.notes.length, 0, "v1.6.0: memo stays out of notes")
  await hear(f8, "우유 사기 메모해")
  await hear(f8, "매모 내일 9시 농협")
  s8 = await stateOf(f8)
  assert.deepEqual(
    s8.memos.map((m) => m.text),
    ["약국 들르기", "3745 임신 소독약", "우유 사기", "내일 9시 농협"],
    "v1.6.0: 메모 family (leading/trailing/매모) all collect in memos",
  )
  assert.equal(s8.notes.length, 0)

  // 20d) 현장 기록(기록·감정·일정)은 notes 에 그대로 📝, 메모 모음에는 안 들어감
  await hear(f8, "기록 3745 임신")
  await hear(f8, "8746 감정 공태")
  await hear(f8, "일정 내일 오후 3시 치과")
  s8 = await stateOf(f8)
  assert.deepEqual(
    s8.notes.map((n) => n.text),
    ["3745 임신", "8746 감정 공태", "📅 [일정] 내일 오후 3시 치과"],
    "v1.6.0: farm records & 일정 stay in notes (📝 현장 기록 모음)",
  )
  assert.equal(s8.memos.length, 4, "v1.6.0: farm records never enter the memo collection")
  assert.equal(s8.items[0]?.done, true, "v1.6.0: 기록 line still auto-checks the checklist")
  lines8 = board(f8).lines
  assert.equal(lines8[lines8.length - 1], "🗒 내일 9시 농협", "v1.6.0: newest memo stays visible under the 📝 rows")
  assert.ok(lines8.some((l) => l.indexOf("📝 ") === 0), "v1.6.0: farm records are 📝 rows")

  // 20e) 잡담은 여전히 안경에 표시하지 않고(렌더 없음) 메모·기록 어디에도 안 쌓임
  await expireVoiceFlashForTest()
  await f8.settled(20)
  h8 = board(f8).lines[0] as string
  renders8 = renderCalls(f8).length
  await hear(f8, "안녕 오늘 날씨 좋지", false)
  assert.equal(renderCalls(f8).length, renders8, "v1.6.0: chatter interim still does not re-render the glasses")
  await hear(f8, "안녕 오늘 날씨 좋지")
  assert.equal(renderCalls(f8).length, renders8, "v1.6.0: chatter final still does not re-render the glasses")
  assert.equal(board(f8).lines[0], h8, "v1.6.0: chatter never reaches the glasses header")
  s8 = await stateOf(f8)
  assert.equal(s8.memos.length, 4, "v1.6.0: chatter is not stored as a memo")
  assert.equal(s8.notes.length, 3, "v1.6.0: chatter is not stored as a farm record")

  // 20f) "메모 보내" 는 여전히 공유 제어 명령 — 메모로 저장되지 않고, 공유는 현장 기록(notes)만
  const copy8 = f8.calls.filter((c) => c.api === "system.copyToClipboard").length
  await hear(f8, "메모 보내")
  s8 = await stateOf(f8)
  assert.equal(s8.memos.length, 4, "v1.6.0: '메모 보내' is shareNotes, not a memo")
  assert.equal(s8.notes.length, 3)
  assert.equal(f8.calls.filter((c) => c.api === "system.copyToClipboard").length, copy8 + 1, "v1.6.0: '메모 보내' copies farm records as before")
  assert.equal(
    f8.calls.filter((c) => c.api === "system.copyToClipboard").pop()?.args[0],
    "[여성일]\n3745 임신\n8746 감정 공태\n📅 [일정] 내일 오후 3시 치과",
    "v1.6.0: 피클로 보내 shares farm records only (memos stay in their own collection)",
  )

  // 20g) "방금 삭제" 는 현장 기록·메모 중 가장 최근 줄을 지운다
  await hear(f8, "메모 잠깐 확인")
  s8 = await stateOf(f8)
  assert.equal(s8.memos.length, 5)
  await hear(f8, "방금 삭제")
  s8 = await stateOf(f8)
  assert.equal(s8.memos.length, 4, "v1.6.0: 방금 삭제 removes the newest memo")
  assert.equal(s8.notes.length, 3, "v1.6.0: 방금 삭제 leaves notes untouched when the memo is newest")

  // 20h) 폰 UI RPC — 메모 수정 · 전체 복사 · 한 줄 삭제 · 저장
  const memo0 = s8.memos[0] as {id: string; text: string}
  s8 = (await f8.request("updateMemo", {id: memo0.id, text: "약국 들르기 (수정)"})) as AppState
  assert.equal(s8.memos[0]?.text, "약국 들르기 (수정)", "v1.6.0: updateMemo edits the memo")
  const copyBefore8 = f8.calls.filter((c) => c.api === "system.copyToClipboard").length
  const memoCopyRes = (await f8.request("copyMemos", {})) as {ok: boolean}
  assert.equal(memoCopyRes.ok, true, "v1.6.0: copyMemos ok")
  assert.equal(
    f8.calls.filter((c) => c.api === "system.copyToClipboard").pop()?.args[0],
    s8.memos.map((m) => m.text).join("\n"),
    "v1.6.0: copyMemos copies every memo line (not farm records)",
  )
  assert.equal(f8.calls.filter((c) => c.api === "system.copyToClipboard").length, copyBefore8 + 1)
  const memoToRemove = s8.memos[1] as {id: string}
  s8 = (await f8.request("removeMemo", {id: memoToRemove.id})) as AppState
  assert.equal(s8.memos.length, 3, "v1.6.0: removeMemo deletes one memo")
  const saved8 = JSON.parse(f8.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(saved8.memos.length, 3, "v1.6.0: memos are persisted in state storage")
  assert.equal(saved8.memos[0]?.text, "약국 들르기 (수정)")

  // 20i) 🔍 조회 내역 — DB 없을 때는 기록 안 함, 조회할 때마다 시간·농장·상태·KPN 요약이 쌓임
  await hear(f8, "조회 3157")
  s8 = await stateOf(f8)
  assert.equal(s8.lookupHistory.length, 0, "v1.6.0: no-DB lookup adds no 조회 내역")
  await hear(f8, "닫아")
  s8 = (await f8.request("loadCowDb", {text: JSON.stringify(dbDoc)})) as AppState
  assert.equal(s8.cowDb?.count, 6, "v1.6.0: cow DB loaded for lookup-history checks")
  await hear(f8, "조회 3157")
  s8 = await stateOf(f8)
  assert.equal(s8.lookupHistory.length, 1, "v1.6.0: voice lookup is logged")
  let e0 = s8.lookupHistory[0] as LookupEntry
  assert.equal(e0.n, "3157")
  assert.equal(e0.total, 2)
  assert.equal(e0.matches.length, 2)
  assert.equal(e0.via, "voice")
  assert.ok(e0.at > 0, "v1.6.0: lookup log has a timestamp")
  assert.equal(e0.farm ?? null, null, "multi-match lookup has no single farm")
  assert.match(e0.summary, /2건/, "v1.6.0: summary carries the match count")
  assert.match(e0.summary, /가람목장/, "v1.6.0: summary names the farm")
  assert.match(e0.summary, /KPN 9001/, "v1.6.0: summary carries the KPN")
  assert.match(e0.summary, /수정완료/, "v1.6.0: summary carries the status")
  assert.equal(s8.notes.length, 3, "v1.6.0: lookup never enters farm records")
  assert.equal(s8.memos.length, 3, "v1.6.0: lookup never enters memos")
  await hear(f8, "닫아")
  await hear(f8, "4496 조회")
  s8 = await stateOf(f8)
  assert.equal(s8.lookupHistory.length, 2, "v1.6.0: a new lookup is prepended")
  e0 = s8.lookupHistory[0] as LookupEntry
  assert.equal(e0.n, "4496")
  assert.equal(e0.farm, "다솜목장", "v1.6.0: single match logs its farm")
  assert.equal(e0.total, 1)
  assert.match(e0.summary, /다솜목장/)
  assert.match(e0.summary, /수정완료/)
  assert.match(e0.summary, /KPN 9003/)
  assert.match(e0.summary, /수정 \d+\/\d+/, "v1.6.0: summary includes the last insemination date")
  await hear(f8, "닫아")
  await hear(f8, "4496 조회")
  s8 = await stateOf(f8)
  assert.equal(s8.lookupHistory.length, 2, "v1.6.0: same lookup within 60s updates the newest entry instead of duplicating")
  await hear(f8, "닫아")
  await hear(f8, "9999 조회")
  s8 = await stateOf(f8)
  assert.equal(s8.lookupHistory.length, 3, "v1.6.0: unmatched number is logged too")
  assert.equal(s8.lookupHistory[0]?.total, 0)
  assert.equal(s8.lookupHistory[0]?.summary, "등록된 개체 없음")
  await hear(f8, "닫아")

  // 20j) 폰 조회(lookupCow)도 via:"phone" 으로 기록 · viewLookup 은 기록 추가 없이 안경에 다시 띄움 · 복사 · 삭제
  s8 = (await f8.request("lookupCow", {query: "나래목장 3157"})) as AppState
  assert.equal(s8.lookupHistory.length, 4, "v1.6.0: phone lookupCow logs too")
  assert.equal(s8.lookupHistory[0]?.via, "phone")
  assert.equal(s8.lookupHistory[0]?.farm, "나래목장")
  s8 = (await f8.request("closeHistory", {})) as AppState
  const targetEntry = s8.lookupHistory.find((l) => l.n === "4496") as LookupEntry
  s8 = (await f8.request("viewLookup", {id: targetEntry.id})) as AppState
  assert.equal(s8.history?.n, "4496", "v1.6.0: viewLookup re-opens the logged cow on the glasses")
  assert.equal(s8.history?.lines[0], "🐂 4496 · 다솜목장 (3303-4496-3)", "v1.6.0: history lines rebuilt from the log entry")
  assert.equal(s8.lookupHistory.length, 4, "v1.6.0: viewLookup does not add a new log entry")
  s8 = (await f8.request("closeHistory", {})) as AppState
  const cBefore = f8.calls.filter((c) => c.api === "system.copyToClipboard").length
  const copyOne = (await f8.request("copyLookup", {id: targetEntry.id})) as {ok: boolean}
  assert.equal(copyOne.ok, true, "v1.6.0: copyLookup ok")
  assert.equal(
    f8.calls.filter((c) => c.api === "system.copyToClipboard").pop()?.args[0],
    `🐂 4496 · 다솜목장\n${targetEntry.summary}`,
    "v1.6.0: copyLookup copies number + summary",
  )
  assert.equal(f8.calls.filter((c) => c.api === "system.copyToClipboard").length, cBefore + 1)
  const copyAllRes = (await f8.request("copyLookups", {})) as {ok: boolean}
  assert.equal(copyAllRes.ok, true, "v1.6.0: copyLookups ok")
  assert.equal(
    String(f8.calls.filter((c) => c.api === "system.copyToClipboard").pop()?.args[0] || "").split("\n").length,
    8,
    "v1.6.0: copyLookups copies every logged entry (2 lines each)",
  )
  const saved8b = JSON.parse(f8.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(saved8b.lookupHistory.length, 4, "v1.6.0: lookup history is persisted in state storage")
  s8 = (await f8.request("removeLookup", {id: targetEntry.id})) as AppState
  assert.equal(s8.lookupHistory.length, 3, "v1.6.0: removeLookup deletes one entry")

  // 20k) "다 지워" 는 체크리스트·현장 기록·메모를 비우고 조회 내역은 유지 · 재시작해도 메모와 조회 내역이 남는다
  await hear(f8, "다 지워")
  s8 = await stateOf(f8)
  assert.equal(s8.items.length, 0)
  assert.equal(s8.notes.length, 0, "v1.6.0: 다 지워 clears farm records")
  assert.equal(s8.memos.length, 0, "v1.6.0: 다 지워 clears the memo collection too")
  assert.equal(s8.lookupHistory.length, 3, "v1.6.0: 다 지워 keeps the lookup history log")
  await expireVoiceFlashForTest()
  await f8.settled(20)
  assert.equal(board(f8).lines[1], '🎙 대기 중 — "기록 …" 또는 개체번호로 시작', "v1.6.0: idle board after clearing all")
  await hear(f8, "메모 다시 확인")
  s8 = await stateOf(f8)
  const persisted = JSON.parse(f8.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(persisted.memos.length, 1, "v1.6.0: new memo after clear is persisted")
  assert.equal(persisted.lookupHistory.length, 3)
  const f9 = fakeSession<Channels>({storage: {"pickleG2.state.v1": JSON.stringify(persisted)}})
  f9.connect(true, "Even Realities G2")
  await startMiniapp(f9.session)
  await f9.settled(20)
  setCapabilities(f9, G2_CAPS)
  await f9.settled(20)
  const s9 = (await f9.request("getState", {})) as AppState
  assert.equal(s9.memos.length, 1, "v1.6.0: memos survive a restart via session.storage")
  assert.equal(s9.memos[0]?.text, "다시 확인")
  assert.equal(s9.lookupHistory.length, 3, "v1.6.0: lookup history survives a restart via session.storage")
  assert.equal(s9.notes.length, 0)
  await f9.request("clearMemos", {})
  await f9.request("clearLookups", {})
  stopTimersForTest()

  // 21) v1.6.1 — 음성 "정렬" / "원래대로" (4자리 개체번호 오름차순 · === 구분선 유지) · 폰 버튼 RPC.
  // 21a) 단위 검증 — 명령 인식(오인식 정열 포함) · 숫자 추출(소 태그 가운데 4자리) · 그룹별 정렬.
  assert.equal(parseSortCommand("정렬"), "sort", "v1.6.1: 정렬 → sort")
  assert.equal(parseSortCommand("정렬해"), "sort")
  assert.equal(parseSortCommand("정렬해줘"), "sort")
  assert.equal(parseSortCommand("번호 정렬"), "sort")
  assert.equal(parseSortCommand("번호순"), "sort")
  assert.equal(parseSortCommand("번호순으로 정렬해줘"), "sort")
  assert.equal(parseSortCommand("오름차순"), "sort")
  assert.equal(parseSortCommand("숫자 정렬"), "sort")
  assert.equal(parseSortCommand("정열"), "sort", "v1.6.1: STT variant 정열 → sort")
  assert.equal(parseSortCommand("번호 정열해줘"), "sort")
  assert.equal(parseSortCommand("원래대로"), "restore")
  assert.equal(parseSortCommand("정렬 취소"), "restore", "v1.6.1: 정렬 취소 → restore (not sort)")
  assert.equal(parseSortCommand("순서 복구"), "restore")
  assert.equal(parseSortCommand("3745 완료"), null)
  assert.equal(parseSortCommand("오늘 날씨"), null)
  assert.equal(matchDictationCommand("정렬해줘"), "sortChecklist", "v1.6.1: 정렬 is a control command")
  assert.equal(matchDictationCommand("번호순으로 정렬해줘"), "sortChecklist")
  assert.equal(matchDictationCommand("원래대로"), "restoreOrder")
  assert.equal(matchDictationCommand("정렬 취소"), "restoreOrder")
  assert.equal(isSortCommand(matchDictationCommand("정렬")), true)
  assert.equal(classifyDictation("정렬해줘", "smart"), null, "v1.6.1: 정렬 is never dictation (smart)")
  assert.equal(classifyDictation("원래대로", "smart"), null, "v1.6.1: 원래대로 is never dictation (smart)")
  assert.equal(isMemoCommand("정렬해줘"), false, "v1.6.1: 정렬 is not a memo command")
  assert.equal(extractSortNumber("1723 0725 0"), 725, "v1.6.1: cow tag sorts by its middle 4 digits (cowdb mid4)")
  assert.equal(extractSortNumber("☐ 1동 · 0750"), 750, "v1.6.1: leading text + number sorts by that number")
  assert.equal(extractSortNumber("8787"), 8787)
  assert.equal(extractSortNumber("0043"), 43)
  assert.equal(extractSortNumber("=== 1동 ==="), null, "v1.6.1: group divider has no sort number")
  assert.equal(extractSortNumber("수정 소독"), null)
  assert.equal(isGroupDivider("=== 1동 ==="), true)
  assert.equal(isGroupDivider("=== 김재연 ==="), true)
  assert.equal(isGroupDivider("8787 수정"), false)
  const unitSorted = sortChecklistByNumber([
    {text: "=== 1동 ==="},
    {text: "5042 수정"},
    {text: "0043 감정"},
    {text: "메모 항목"},
    {text: "2008 수정"},
    {text: "=== 김재연 ==="},
    {text: "0750 수정"},
    {text: "1723 0725 0"},
    {text: "없는 번호"},
  ])
  assert.deepEqual(
    unitSorted.items.map((i) => i.text),
    [
      "=== 1동 ===",
      "0043 감정",
      "2008 수정",
      "5042 수정",
      "메모 항목",
      "=== 김재연 ===",
      "1723 0725 0",
      "0750 수정",
      "없는 번호",
    ],
    "v1.6.1: sort each === group ascending (0043 < 0725 < 0750 < 2008 < 5042), dividers stay, non-numeric at group end",
  )
  assert.equal(unitSorted.numbered, 5)
  assert.equal(unitSorted.changed, true)

  // 21b) 안경 음성 "정렬" → 즉시 재정렬 · 2.5초 머리글 배너 · 받아쓰기/메모/조회 어디에도 안 남음
  const list10 = [
    "=== 1동 ===",
    "5042 수정",
    "0043 감정",
    "메모 항목",
    "2008 수정",
    "=== 김재연 ===",
    "0750 수정",
    "1723 0725 0",
  ].join("\n")
  const sorted10 = [
    "=== 1동 ===",
    "0043 감정",
    "2008 수정",
    "5042 수정",
    "메모 항목",
    "=== 김재연 ===",
    "1723 0725 0",
    "0750 수정",
  ]
  const f10 = fakeSession<Channels>()
  f10.connect(true, "Even Realities G2")
  await startMiniapp(f10.session)
  await f10.settled(20)
  setCapabilities(f10, G2_CAPS)
  await f10.settled(20)
  await f10.request("clearAll", {})
  await f10.request("clearNotes", {})
  await f10.request("clearMemos", {})
  await f10.request("clearLookups", {})
  let s10 = (await f10.request("setText", {text: list10, title: "여성일"})) as AppState
  s10 = (await f10.request("setSettings", {
    settings: {...s10.settings, autoScroll: false, dictateFilter: "smart", dictateEnabled: true, voiceControl: true, screenRows: "auto"},
  })) as AppState
  const orig10 = s10.items.map((i) => i.text)
  const origIds10 = s10.items.map((i) => i.id)
  assert.deepEqual(orig10, list10.split("\n"), "v1.6.1: pasted order before sorting")
  assert.equal(s10.originalOrder ?? null, null, "v1.6.1: new list has no pre-sort snapshot yet")
  const item0043 = s10.items.find((i) => i.text === "0043 감정") as {id: string}
  await f10.request("toggleItem", {id: item0043.id})
  let renders10 = renderCalls(f10).length
  await hear(f10, "정렬해줘")
  assert.ok(renderCalls(f10).length > renders10, "v1.6.1: 정렬 re-renders the glasses immediately")
  s10 = await stateOf(f10)
  assert.deepEqual(s10.items.map((i) => i.text), sorted10, "v1.6.1: voice 정렬해줘 sorts ascending inside each group")
  assert.equal(s10.items.find((i) => i.text === "0043 감정")?.done, true, "v1.6.1: done marks carry through the sort")
  assert.deepEqual(s10.originalOrder, origIds10, "v1.6.1: original pasted order is kept for 원래대로")
  assert.equal(s10.notes.length, 0, "v1.6.1: 정렬 is never stored as dictation")
  assert.equal(s10.memos.length, 0, "v1.6.1: 정렬 is never stored as a memo")
  assert.equal(s10.lookupHistory.length, 0, "v1.6.1: 정렬 is never a lookup")
  assert.equal(s10.history ?? null, null)
  assert.equal(board(f10).lines[0], "✓ 숫자 오름차순 정렬", "v1.6.1: 2.5s header flash confirms the sort")
  assert.equal(board(f10).lines[1], "□ === 1동 ===", "v1.6.1: divider stays in place on the glasses")
  assert.equal(board(f10).lines[2], "✓ 0043 감정", "v1.6.1: first sorted item shows right after the divider")
  assert.match(s10.lastVoice || "", /숫자 오름차순 정렬/, "v1.6.1: phone feedback names the sort")
  await expireVoiceFlashForTest()
  await f10.settled(20)
  assert.equal(board(f10).lines[0], "여성일 · ✓ 1/8 · 📝 0 · 🎙자동", "v1.6.1: normal header returns after the sort banner")

  // 21c) "원래대로" → 붙여넣은 순서 그대로 복구 (체크 상태 유지), 받아쓰기 없음
  renders10 = renderCalls(f10).length
  await hear(f10, "원래대로")
  assert.ok(renderCalls(f10).length > renders10, "v1.6.1: 원래대로 re-renders the glasses immediately")
  assert.equal(board(f10).lines[0], "✓ 원래 순서로 복구", "v1.6.1: restore flash banner")
  s10 = await stateOf(f10)
  assert.deepEqual(s10.items.map((i) => i.text), orig10, "v1.6.1: 원래대로 restores the pasted order")
  assert.equal(s10.items.find((i) => i.text === "0043 감정")?.done, true, "v1.6.1: done mark survives the restore")
  assert.equal(s10.originalOrder ?? null, null, "v1.6.1: snapshot is cleared after restore")
  assert.equal(s10.notes.length, 0, "v1.6.1: 원래대로 is never stored as dictation")
  assert.equal(s10.memos.length, 0)
  assert.match(s10.lastVoice || "", /원래 순서로 복구/)
  await expireVoiceFlashForTest()
  await f10.settled(20)

  // 21d) 여러 번 정렬해도 처음 붙여넣은 순서를 덮어쓰지 않는다 · "정렬 취소" · "순서 복구"
  await hear(f10, "번호 정렬")
  await hear(f10, "오름차순")
  s10 = await stateOf(f10)
  assert.deepEqual(s10.items.map((i) => i.text), sorted10, "v1.6.1: sorting twice keeps the list sorted")
  await hear(f10, "정렬 취소")
  s10 = await stateOf(f10)
  assert.deepEqual(s10.items.map((i) => i.text), orig10, "v1.6.1: repeated sorts do not overwrite the original order (정렬 취소 → pasted order)")
  await hear(f10, "정렬해")
  await hear(f10, "순서 복구")
  s10 = await stateOf(f10)
  assert.deepEqual(s10.items.map((i) => i.text), orig10, "v1.6.1: 순서 복구 restores too")

  // 21e) STT 오인식 정열 · 바닥 변형(번호순 · 숫자 정렬) 모두 정렬
  for (const phrase10 of ["번호순", "숫자 정렬", "정열"]) {
    await hear(f10, phrase10)
    s10 = await stateOf(f10)
    assert.deepEqual(s10.items.map((i) => i.text), sorted10, `v1.6.1: "${phrase10}" sorts the checklist`)
    await hear(f10, "원래대로")
    s10 = await stateOf(f10)
    assert.deepEqual(s10.items.map((i) => i.text), orig10, `v1.6.1: 원래대로 after "${phrase10}"`)
  }

  // 21f) 복구할 순서가 없을 때 "원래대로" → 안내만, 렌더 없음
  renders10 = renderCalls(f10).length
  await hear(f10, "원래대로")
  assert.equal(renderCalls(f10).length, renders10, "v1.6.1: nothing to restore → no glasses render")
  s10 = await stateOf(f10)
  assert.match(s10.lastVoice || "", /복구할 원래 순서 없음/)
  assert.deepEqual(s10.items.map((i) => i.text), orig10)

  // 21g) 🎙 전부 받아쓰기(all)에서도 "정렬" · "원래대로" 는 받아쓰기로 저장되지 않고, interim 미리보기도 없음
  s10 = (await f10.request("setSettings", {settings: {...s10.settings, dictateFilter: "all"}})) as AppState
  renders10 = renderCalls(f10).length
  await hear(f10, "정렬해줘", false)
  assert.equal(renderCalls(f10).length, renders10, "v1.6.1: 정렬 interim never previews on the glasses (even in all filter)")
  await hear(f10, "정렬해줘")
  await hear(f10, "원래대로")
  s10 = await stateOf(f10)
  assert.equal(s10.notes.length, 0, "v1.6.1: all filter still never stores 정렬/원래대로 as dictation")
  assert.equal(s10.memos.length, 0)
  assert.deepEqual(s10.items.map((i) => i.text), orig10)
  s10 = (await f10.request("setSettings", {settings: {...s10.settings, dictateFilter: "smart"}})) as AppState
  await expireVoiceFlashForTest()
  await f10.settled(20)

  // 21h) 폰 버튼 RPC — sortChecklist · restoreOrder
  renders10 = renderCalls(f10).length
  s10 = (await f10.request("sortChecklist", {})) as AppState
  assert.ok(renderCalls(f10).length > renders10, "v1.6.1: sortChecklist button re-renders the glasses")
  assert.deepEqual(s10.items.map((i) => i.text), sorted10, "v1.6.1: sortChecklist RPC sorts")
  assert.deepEqual(s10.originalOrder, origIds10, "v1.6.1: sortChecklist keeps the original order")
  assert.equal(board(f10).lines[0], "✓ 숫자 오름차순 정렬")
  s10 = (await f10.request("restoreOrder", {})) as AppState
  assert.deepEqual(s10.items.map((i) => i.text), orig10, "v1.6.1: restoreOrder RPC restores")
  assert.equal(s10.originalOrder ?? null, null)
  assert.equal(board(f10).lines[0], "✓ 원래 순서로 복구")

  // 21i) 새 목록 붙여넣기 · "새로 시작" 은 정렬 전 순서를 비운다
  await hear(f10, "정렬")
  s10 = await stateOf(f10)
  assert.ok((s10.originalOrder?.length || 0) > 0, "v1.6.1: sorted list has a snapshot")
  s10 = (await f10.request("setText", {text: "8787 수정\n0043 감정", title: "새 목록"})) as AppState
  assert.equal(s10.originalOrder ?? null, null, "v1.6.1: new list paste clears the pre-sort snapshot")
  const newListIds10 = s10.items.map((i) => i.id)
  await hear(f10, "정렬")
  s10 = await stateOf(f10)
  assert.deepEqual(s10.items.map((i) => i.text), ["0043 감정", "8787 수정"], "v1.6.1: new list sorts")
  assert.deepEqual(s10.originalOrder, newListIds10, "v1.6.1: snapshot is the new list order")
  await hear(f10, "다 지워")
  s10 = await stateOf(f10)
  assert.equal(s10.items.length, 0)
  assert.equal(s10.originalOrder ?? null, null, "v1.6.1: 새로 시작 clears the pre-sort snapshot")
  await expireVoiceFlashForTest()
  await f10.settled(20)

  // 21j) 번호 없는 목록 · 빈 목록 → 안내만 (원래 순서 유지, 렌더 없음)
  s10 = (await f10.request("setText", {text: "수정 소독\n약국 들르기", title: "번호 없음"})) as AppState
  renders10 = renderCalls(f10).length
  await hear(f10, "정렬")
  assert.equal(renderCalls(f10).length, renders10, "v1.6.1: no numbered items → no glasses render")
  s10 = await stateOf(f10)
  assert.deepEqual(s10.items.map((i) => i.text), ["수정 소독", "약국 들르기"], "v1.6.1: unnumbered list stays in order")
  assert.equal(s10.originalOrder ?? null, null)
  assert.match(s10.lastVoice || "", /정렬할 번호 없음/)
  assert.equal(s10.notes.length, 0)
  await f10.request("clearAll", {})
  await hear(f10, "정렬")
  s10 = await stateOf(f10)
  assert.match(s10.lastVoice || "", /정렬할 체크리스트 없음/)

  // 21k) 정렬 전 순서는 저장되어 재시작 후에도 "원래대로" 로 복구된다
  s10 = (await f10.request("setText", {text: "8787 수정\n0043 감정", title: "재시작"})) as AppState
  await hear(f10, "정렬")
  const persisted10 = JSON.parse(f10.storage.get("pickleG2.state.v1") as string) as AppState
  assert.equal(persisted10.originalOrder?.length, 2, "v1.6.1: pre-sort snapshot is persisted in state storage")
  const f11 = fakeSession<Channels>({storage: {"pickleG2.state.v1": JSON.stringify(persisted10)}})
  f11.connect(true, "Even Realities G2")
  await startMiniapp(f11.session)
  await f11.settled(20)
  setCapabilities(f11, G2_CAPS)
  await f11.settled(20)
  let s11 = (await f11.request("getState", {})) as AppState
  assert.deepEqual(s11.items.map((i) => i.text), ["0043 감정", "8787 수정"], "v1.6.1: sorted order survives a restart")
  assert.equal(s11.originalOrder?.length, 2, "v1.6.1: originalOrder survives a restart")
  await hear(f11, "원래대로")
  s11 = await stateOf(f11)
  assert.deepEqual(s11.items.map((i) => i.text), ["8787 수정", "0043 감정"], "v1.6.1: 원래대로 works after a restart")
  await expireVoiceFlashForTest()
  await f11.settled(20)
  await f11.request("clearAll", {})

  stopTimersForTest()

  console.log(
    "smoke test OK —",
    renderCalls(fake).length + renderCalls(f2).length,
    "renders,",
    fake.storage.size,
    "storage keys, unified board = 1 text element (v1.6.1 음성 정렬/원래대로 · 번호 오름차순 · === 그룹 유지; v1.6.0 메모 … separate memo collection 🗒 + 🔍 lookup history; v1.5.1 glasses never show chatter; v1.5.0 smart 기록·감정·수정·처치·비육·분만·일정·농장 [이름] 활성 농장 🏠; v1.4.2 smart 기록·감정·수정만; v1.4.1 lookup misheard 좋해/조해/조희·이녁/이려; v1.4.0 📝 rows + record commands + 내비 차단; v1.3.0 7-row screen + host capacity; v1.2.0 auto-scroll + doc overlay; v1.1.0 cow history; v1.0.5 filters; v1.0.6 voice share/clear)",
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
