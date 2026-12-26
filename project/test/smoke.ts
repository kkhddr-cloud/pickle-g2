/**
 * Smoke test — drives the real background logic with the SDK's fake session
 * (no phone, no glasses).  Run: bun run test/smoke.ts
 */

import assert from "node:assert/strict"
import {fakeSession} from "@mentra/miniapp/testing"
import type {AppState, Channels} from "../src/shared/channels"
import {startMiniapp} from "../src/background/app"

function renderCalls(fake: ReturnType<typeof fakeSession<Channels>>) {
  return fake.calls.filter((c) => c.api === "display.render").map((c) => c.args as unknown[])
}

async function main() {
  const fake = fakeSession<Channels>()
  fake.connect(true, "Even Realities G2")
  await startMiniapp(fake.session)
  await fake.settled(20)

  // Initial state: empty list → clear frame.
  assert.equal(fake.calls.filter((c) => c.api === "display.render").length, 1, "initial render")
  assert.deepEqual(renderCalls(fake)[0][0], [], "initial frame is empty")

  // 1) Pickle notification → parsed and pinned (no durationMs).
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
  let frame = last[0] as Array<{id: string; text: string; type: string}>
  let opts = last[1] as {durationMs?: number} | undefined
  assert.equal(opts && opts.durationMs, undefined, "no durationMs → pinned")
  assert.equal(frame.length, 5, "header + 4 items")
  assert.match(frame[0].text, /피클 체크리스트/, "generic title → default")
  assert.match(frame[0].text, /1\/1/, "page 1/1")
  assert.equal(frame[1].text, "□ 여성일 체크리스트")
  assert.equal(frame[2].text, "□ 0612 수정")

  // 2) UI RPC: toggle an item, read state.
  let st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items.length, 4)
  assert.equal(st.notifications.length, 1)
  const target = st.items[2] as {id: string; text: string}
  st = (await fake.request("toggleItem", {id: target.id})) as AppState
  assert.equal(st.items[2]?.done, true)
  calls = renderCalls(fake)
  frame = calls[calls.length - 1][0] as Array<{text: string}>
  assert.equal(frame[3].text, "✓ 0231 낭종", "glasses synced on check")

  // 3) Single tap on glasses checks the next unchecked item on this page.
  fake.emit(fake.session.input.onTouch, {kind: "single_tap"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[0]?.done, true, "single tap checks first unchecked on page")
  assert.equal(st.items[2]?.done, true, "already checked stays")

  // Double tap undoes last.
  fake.emit(fake.session.input.onTouch, {kind: "double_tap"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.items[0]?.done, false, "double tap undo")

  // 4) Long list → pagination; swipe_up goes to next page.
  const long = Array.from({length: 10}, (_, i) => `0${100 + i} 항목${i + 1}`).join("\n")
  st = (await fake.request("setText", {text: long, title: "여성일"})) as AppState
  assert.equal(st.items.length, 10)
  assert.equal(st.pages, 2, "10 items / 6 per page = 2 pages")
  calls = renderCalls(fake)
  frame = calls[calls.length - 1][0] as Array<{text: string}>
  assert.equal(frame.length, 7, "header + 6 items on page 1")
  assert.match(frame[0].text, /여성일\s+1\/2/, "header title + page")

  fake.emit(fake.session.input.onTouch, {kind: "swipe_up"})
  await fake.settled(20)
  st = (await fake.request("getState", {})) as AppState
  assert.equal(st.page, 1, "swipe_up → next page")
  calls = renderCalls(fake)
  frame = calls[calls.length - 1][0] as Array<{text: string}>
  assert.equal(frame.length, 5, "header + 4 items on page 2")

  // 5) Long press hides the glasses; long press again shows.
  fake.emit(fake.session.input.onTouch, {kind: "long_press"})
  await fake.settled(20)
  calls = renderCalls(fake)
  assert.deepEqual(calls[calls.length - 1][0], [], "hidden → clear frame")
  fake.emit(fake.session.input.onTouch, {kind: "long_press"})
  await fake.settled(20)
  calls = renderCalls(fake)
  assert.ok((calls[calls.length - 1][0] as unknown[]).length > 1, "shown again")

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

  st = (await fake.request("clearAll", {})) as AppState
  assert.equal(st.items.length, 0)
  assert.equal(st.visible, true)
  calls = renderCalls(fake)
  assert.deepEqual(calls[calls.length - 1][0], [], "clearAll empties glasses")

  // 8) Persistence: state is in session.storage.
  assert.ok(fake.storage.get("pickleG2.state.v1"), "state persisted")

  console.log("smoke test OK —", fake.calls.filter((c) => c.api === "display.render").length, "renders,", fake.storage.size, "storage keys")
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
