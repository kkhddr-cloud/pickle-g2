/**
 * Korean voice commands for the glasses checklist.
 *
 * Runs in the background JSContext (bare JS engine — no DOM, no Node APIs),
 * so this file sticks to plain ECMAScript.
 *
 * Examples:
 *   "3745 완료"        → check the item whose number is 3745
 *   "3745 취소"        → uncheck it
 *   "0612 0624 완료"   → check both (several numbers in one sentence)
 *   "삼 칠 사 오 완료"  → Korean digit names → 3745
 *   "다음 페이지"       → next page
 *   "이전 쪽"          → previous page
 *   "화면 숨겨" / "화면 켜"
 *   "되돌리기" / "방금 취소" → undo the last check
 *   "받아쓰기 켜" / "마이크 켜" → record dictation again
 *   "받아쓰기 꺼" / "마이크 꺼" → stop recording dictation (checklist commands keep working)
 *   "피클로 보내" / "메모 보내" → copy all notes + open the phone share sheet (v1.0.6)
 *   "새로 시작" / "화면 비워" → clear checklist + notes and show a 2s "✓ 화면 비움 · 새로 시작" (v1.0.6)
 *   "메모 우유 사기" / "우유 사기 메모해" → memo collection (🗒 메모 모음), separate from farm records (v1.6.0)
 */

import type {DictateFilter} from "./channels"

export type VoiceAction = "nextPage" | "prevPage" | "show" | "hide" | "undoLast"
export type VoiceIntent = "done" | "undo"
/** Control commands heard on the glasses mic (never stored as notes). */
export type DictateCommand =
  | "dictateOn"
  | "dictateOff"
  | "deleteLast"
  | "nextPage"
  | "prevPage"
  | "hide"
  | "show"
  | "shareNotes"
  | "clearBoard"
  | "scrollOff"
  | "scrollOn"
  | "scrollNext"
  | "scrollTop"
  | "sortChecklist"
  | "restoreOrder"
  | null

export interface VoiceResult {
  /** Digit groups (3–4 digits) heard in the sentence. */
  numbers: string[]
  /** "done" (완료/체크/…) or "undo" (취소/해제/…), if any keyword was heard. */
  intent: VoiceIntent | null
  /** Indices of `items` matched by number or by item text. */
  itemIndexes: number[]
  /** Page / screen / undo command, if any. */
  action: VoiceAction | null
}

// Korean names of digits — speech recognition sometimes returns these instead of numerals.
const DIGIT_WORDS: Record<string, string> = {
  공: "0",
  영: "0",
  일: "1",
  이: "2",
  삼: "3",
  사: "4",
  오: "5",
  육: "6",
  륙: "6",
  칠: "7",
  팔: "8",
  구: "9",
}

// A run of 3+ Korean digit names (e.g. "삼칠사오", "영 일 영 사") → digits.
const KO_DIGIT_RUN = /(?:[공영일이삼사오육륙칠팔구]\s*){3,}/g

const DONE_WORDS = ["완료", "체크", "채크", "끝", "됐어", "됐다", "됬어", "오케이", "오케", "확인"]
const UNDO_WORDS = ["취소", "해제", "되돌려", "아니"]

const NEXT_PHRASES = ["다음페이지", "다음쪽"]
const PREV_PHRASES = ["이전페이지", "이전쪽"]
const HIDE_PHRASES = ["화면숨겨", "화면꺼", "화면가려"]
const SHOW_PHRASES = ["화면켜", "화면보여", "화면표시"]
const UNDO_LAST_PHRASES = ["되돌리기", "방금취소"]

function convertKoreanDigits(t: string): string {
  return t.replace(KO_DIGIT_RUN, (run) => {
    let out = ""
    for (const ch of run) {
      const d = DIGIT_WORDS[ch]
      if (d) out += d
    }
    return out
  })
}

/** "3 7 4 5" → "3745" (only consecutive single-digit tokens are joined). */
function mergeSpacedDigits(t: string): string {
  const toks = t.split(/\s+/).filter(Boolean)
  const out: string[] = []
  let run = ""
  const flush = (): void => {
    if (run) {
      out.push(run)
      run = ""
    }
  }
  for (const tok of toks) {
    if (/^\d$/.test(tok)) {
      run += tok
      continue
    }
    flush()
    out.push(tok)
  }
  flush()
  return out.join(" ")
}

function extractNumbers(t: string): string[] {
  const out: string[] = []
  const re = /\d+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(t))) {
    const n = m[0]
    if (n.length >= 3 && n.length <= 4 && out.indexOf(n) === -1) out.push(n)
  }
  return out
}

function stripZeros(n: string): string {
  return n.replace(/^0+(?=\d)/, "")
}

function itemNumbers(text: string): string[] {
  return extractNumbers(text)
}

function compactOf(raw: string): {compact: string; spaced: string} {
  let t = (raw || "").normalize("NFKC").toLowerCase()
  // Drop punctuation so "3, 7, 4, 5." and "완료!" behave like plain words.
  t = t.replace(/[.,!?~·"'`…:;()\[\]{}<>]/g, " ")
  t = convertKoreanDigits(t)
  t = mergeSpacedDigits(t)
  t = t.replace(/됬/g, "됐")
  const compact = t.replace(/\s+/g, "")
  return {compact, spaced: t}
}

function hasAny(compact: string, words: string[]): boolean {
  for (const w of words) {
    if (w && compact.indexOf(w) !== -1) return true
  }
  return false
}

/** Normalize one utterance (exposed for tests). */
export function normalizeSpeech(raw: string): {compact: string; numbers: string[]} {
  const {compact, spaced} = compactOf(raw)
  return {compact, numbers: extractNumbers(spaced)}
}

/**
 * Checklist items whose 3–4 digit number appears in `numbers` (exact first,
 * then ignoring leading zeros: "612" ↔ "0612").
 */
export function findItemIndexesByNumber(numbers: string[], items: Array<{text: string}>): number[] {
  const out: number[] = []
  if (!numbers || numbers.length === 0) return out
  for (let i = 0; i < items.length; i++) {
    const nums = itemNumbers(items[i].text)
    if (nums.some((n) => numbers.indexOf(n) !== -1)) out.push(i)
  }
  if (out.length === 0) {
    const loose = numbers.map(stripZeros)
    for (let i = 0; i < items.length; i++) {
      const nums = itemNumbers(items[i].text).map(stripZeros)
      if (nums.some((n) => loose.indexOf(n) !== -1)) out.push(i)
    }
  }
  return out
}

export function parseVoice(raw: string, items: Array<{text: string}>): VoiceResult {
  const {compact, spaced} = compactOf(raw)
  const numbers = extractNumbers(spaced)

  let action: VoiceAction | null = null
  if (hasAny(compact, NEXT_PHRASES)) action = "nextPage"
  else if (hasAny(compact, PREV_PHRASES)) action = "prevPage"
  else if (hasAny(compact, UNDO_LAST_PHRASES)) action = "undoLast"
  else if (hasAny(compact, HIDE_PHRASES)) action = "hide"
  else if (hasAny(compact, SHOW_PHRASES)) action = "show"

  let intent: VoiceIntent | null = null
  if (hasAny(compact, UNDO_WORDS)) intent = "undo"
  else if (hasAny(compact, DONE_WORDS)) intent = "done"

  const itemIndexes: number[] = []
  if (intent) {
    // 1) by number: exact digits first, then leading-zero-insensitive ("612" ↔ "0612").
    for (const idx of findItemIndexesByNumber(numbers, items)) itemIndexes.push(idx)
    // 2) by item text (no number matched): the sentence contains the item's text.
    if (itemIndexes.length === 0) {
      for (let i = 0; i < items.length; i++) {
        const t = items[i].text.replace(/\s+/g, "").toLowerCase()
        if (t.length >= 2 && compact.indexOf(t) !== -1) itemIndexes.push(i)
      }
    }
  }

  return {numbers, intent, itemIndexes, action}
}

// ---------------------------------------------------------------------------
// Field dictation (현장 받아쓰기)
// ---------------------------------------------------------------------------

const DICTATE_ON_PHRASES = [
  "받아쓰기켜",
  "마이크켜",
  "받아쓰기시작",
  "받아쓰기",
  "받아적기",
  "메모시작",
  "기록시작",
]
const DICTATE_OFF_PHRASES = [
  "받아쓰기꺼",
  "마이크꺼",
  "받아쓰기끝",
  "받아쓰기종료",
  "받아쓰기모드끝",
  "기록끝",
  "기록종료",
  "기록끝내",
  "기록중지",
  "체크모드",
  "체크리스트",
]
const DELETE_LAST_PHRASES = ["방금삭제", "마지막삭제", "방금지워", "마지막지워", "지워", "지워줘", "삭제"]

// v1.0.6 — end-of-visit controls: send the dictated notes to Pickle, or start over.
const SHARE_PHRASES = ["피클로보내", "피클보내", "메모보내", "기록보내", "공유해", "저장하고보내"]
const CLEAR_BOARD_PHRASES = [
  "새로시작",
  "전체삭제",
  "모두지워",
  "다지워",
  "다지우",
  "모두지우",
  "전부지워",
  "전부지우",
  "전부삭제",
  "모두삭제",
  "다삭제",
  "전체지워",
  "화면비워",
  "메모비워",
  "다비워",
  "모두비워",
  "초기화",
]

// v1.2.0 — 자동 스크롤 제어 ("스크롤 멈춰" / "스크롤 켜" / "다음" / "다시 처음").
const SCROLL_OFF_PHRASES = ["스크롤멈춰", "스크롤멈춤", "스크롤꺼", "스크롤정지", "스크롤중지", "자동스크롤꺼", "자동스크롤멈춰", "스크롤하지마"]
const SCROLL_ON_PHRASES = ["스크롤켜", "스크롤시작", "스크롤다시", "자동스크롤켜", "스크롤재시작"]
const SCROLL_NEXT_PHRASES = ["다음", "다음줄", "스크롤다음", "스크롤내려", "다음내용", "다음줄로"]
const SCROLL_TOP_PHRASES = ["다시처음", "처음으로", "처음부터", "다시처음부터", "맨위", "맨위로", "맨처음", "스크롤처음", "처음"]

/** v1.2.0 — is this control command a scroll command? */
export function isScrollCommand(cmd: DictateCommand): cmd is "scrollOff" | "scrollOn" | "scrollNext" | "scrollTop" {
  return cmd === "scrollOff" || cmd === "scrollOn" || cmd === "scrollNext" || cmd === "scrollTop"
}

// v1.6.1 — 체크리스트 정렬 제어 (안경 음성 · 폰 버튼).
//  - "정렬" 계열: 정렬 · 정렬해 · 정렬해줘 · 번호 정렬 · 번호순 · 오름차순 · 숫자 정렬 (+ STT 오인식 "정열")
//  - "원래대로" 계열: 원래대로 · 정렬 취소 · 순서 복구
const SORT_CHECKLIST_PHRASES = [
  "정렬",
  "정렬해",
  "정렬해줘",
  "정렬해줘요",
  "정렬해주세요",
  "정렬해라",
  "정렬좀",
  "정렬시켜",
  "정렬시켜줘",
  "번호정렬",
  "번호정렬해",
  "번호정렬해줘",
  "번호순",
  "번호순으로",
  "번호순서",
  "번호순서대로",
  "숫자정렬",
  "숫자정렬해줘",
  "오름차순",
  "오름차순으로",
  "오름차순정렬",
  "오름차순으로정렬",
  // STT 오인식: "정렬" → "정열"
  "정열",
  "정열해",
  "정열해줘",
  "번호정열",
  "숫자정열",
  "오름차순정열",
]
const RESTORE_ORDER_PHRASES = [
  "원래대로",
  "원래대로해",
  "원래대로해줘",
  "원래순서",
  "원래순서로",
  "원래순서대로",
  "정렬취소",
  "정렬취소해",
  "정렬취소해줘",
  "정렬해제",
  "정렬되돌려",
  "정렬되돌리기",
  "순서복구",
  "순서복구해",
  "순서복구해줘",
  "순서되돌려",
  "초기순서",
  "처음순서",
]

function sortCommandOfCompact(compact: string): "sort" | "restore" | null {
  if (!compact) return null
  // "정렬 취소" 는 복구 — 정렬보다 먼저 본다.
  if (matchesCmd(compact, RESTORE_ORDER_PHRASES)) return "restore"
  if (matchesCmd(compact, SORT_CHECKLIST_PHRASES)) return "sort"
  if (compact.length <= 14) {
    if (compact.indexOf("정렬") !== -1 || compact.indexOf("정열") !== -1) return "sort"
    if (compact.indexOf("번호순") !== -1 || compact.indexOf("오름차순") !== -1) return "sort"
  }
  return null
}

/** v1.6.1 — "정렬" / "원래대로" checklist order control command, or null. */
export function parseSortCommand(raw: string): "sort" | "restore" | null {
  const {compact} = compactOf(raw)
  return sortCommandOfCompact(compact)
}

/** v1.6.1 — is this control command a checklist sort / restore command? */
export function isSortCommand(cmd: DictateCommand): cmd is "sortChecklist" | "restoreOrder" {
  return cmd === "sortChecklist" || cmd === "restoreOrder"
}

/**
 * Command phrases are matched against the space-free utterance. Short single
 * words ("지워", "삭제") must be the whole utterance; longer phrases may carry
 * a few extra syllables ("이제 기록 끝", "체크 모드로").
 */
function matchesCmd(compact: string, phrases: string[]): boolean {
  for (const p of phrases) {
    if (!p) continue
    if (compact === p) return true
    if (p.length >= 3 && compact.indexOf(p) !== -1 && compact.length <= p.length + 4) return true
  }
  return false
}

/** "받아쓰기 켜" / "받아쓰기" / "기록 시작" — turn dictation on. */
export function isDictateStart(raw: string): boolean {
  const {compact} = compactOf(raw)
  if (!compact) return false
  if (matchesCmd(compact, DICTATE_OFF_PHRASES)) return false
  return matchesCmd(compact, DICTATE_ON_PHRASES)
}

/** Control commands (never stored as notes). Independent of the dictation filter. */
export function matchDictationCommand(raw: string): DictateCommand {
  const {compact} = compactOf(raw)
  if (!compact) return null
  // OFF before ON: "받아쓰기 꺼" also contains the ON phrase "받아쓰기".
  if (matchesCmd(compact, DICTATE_OFF_PHRASES)) return "dictateOff"
  if (matchesCmd(compact, DICTATE_ON_PHRASES)) return "dictateOn"
  // v1.0.6: "메모 보내" carries the wake word 메모 → must match here before dictation.
  if (matchesCmd(compact, SHARE_PHRASES)) return "shareNotes"
  if (matchesCmd(compact, CLEAR_BOARD_PHRASES)) return "clearBoard"
  // v1.6.1 — checklist order controls (never stored as dictation/memo/lookup).
  const sortCmd = sortCommandOfCompact(compact)
  if (sortCmd === "restore") return "restoreOrder"
  if (sortCmd === "sort") return "sortChecklist"
  // v1.2.0 — scroll controls. Page commands ("다음 페이지") win over bare "다음".
  if (matchesCmd(compact, NEXT_PHRASES)) return "nextPage"
  if (matchesCmd(compact, PREV_PHRASES)) return "prevPage"
  if (matchesCmd(compact, SCROLL_OFF_PHRASES)) return "scrollOff"
  if (matchesCmd(compact, SCROLL_ON_PHRASES)) return "scrollOn"
  if (matchesCmd(compact, SCROLL_TOP_PHRASES)) return "scrollTop"
  if (matchesCmd(compact, SCROLL_NEXT_PHRASES)) return "scrollNext"
  if (matchesCmd(compact, DELETE_LAST_PHRASES)) return "deleteLast"
  if (matchesCmd(compact, HIDE_PHRASES)) return "hide"
  if (matchesCmd(compact, SHOW_PHRASES)) return "show"
  return null
}

// A run of 3+ Korean digit names ("삼칠사오", "구 일 공 사") → digits.
// Unlike KO_DIGIT_RUN used for command matching, this never swallows the
// space after the run, so "구 일 공 사 3745" becomes "9104 3745".
const KO_DIGIT_RUN3 = /[공영일이삼사오육륙칠팔구](?:[ \t]*[공영일이삼사오육륙칠팔구]){2,}/g

function convertKoreanDigitRuns(t: string): string {
  return t.replace(KO_DIGIT_RUN3, (run) => {
    let out = ""
    for (const ch of run) {
      const d = DIGIT_WORDS[ch]
      if (d) out += d
    }
    return out
  })
}

/** "3 7 4 5" → "3745"; a very long single-digit run splits into 4-digit IDs. */
function mergeDictationDigits(t: string): string {
  const toks = t.split(/\s+/).filter(Boolean)
  const out: string[] = []
  let run = ""
  const flush = (): void => {
    if (!run) return
    if (run.length > 4 && run.length % 4 === 0) {
      for (let i = 0; i < run.length; i += 4) out.push(run.slice(i, i + 4))
    } else {
      out.push(run)
    }
    run = ""
  }
  for (const tok of toks) {
    if (/^\d$/.test(tok)) {
      run += tok
      continue
    }
    flush()
    out.push(tok)
  }
  flush()
  return out.join(" ")
}

/**
 * Normalize one dictated line without touching Korean words: only digit runs
 * are joined ("3 7 4 5" → "3745", "삼칠사오" → "3745", "구 일 공 사" →
 * "9104"). Words like 임신 · 공태 · 무발정 · 피지 · 수정 stay as heard.
 */
export function normalizeDictation(raw: string): string {
  let t = (raw || "").normalize("NFKC")
  t = t.replace(/[.,!?~·"'`…:;()\[\]{}<>]/g, " ")
  t = t.replace(/\s+/g, " ").trim()
  if (!t) return ""
  t = convertKoreanDigitRuns(t)
  t = mergeDictationDigits(t)
  return t.replace(/\s+/g, " ").trim()
}

// ---------------------------------------------------------------------------
// v1.0.5 — dictation signal filter (호출어 / 개체·축산 자동 / 전부)
// ---------------------------------------------------------------------------

/** Wake words that start an intentional dictation line in "trigger" mode. */
// v1.6.0 — "매모" is a safe STT variant of "메모".
export const WAKE_WORDS = ["기록", "메모", "피클", "매모"]

/**
 * v1.4.2 / v1.5.0 — "smart" 모드에서 받아쓰기로 통과하는 목적 명령어.
 *
 * v1.4.0에서는 농가 업무 키워드(임신·낭종·황체…)나 숫자 2개("3745 1624")만
 * 있어도 전부 받아썼지만, v1.4.2부터는 "기록 · 감정 · 수정" 명령어가 명확히
 * 든 발화만 통과시키고 나머지는 모두 차단한다. v1.5.0에서 아래 명령어를 더했다.
 *
 *  - 기록 계열(기록/메모/피클/저장…): stripRecordCommands 가 명령어를 지우고 본문만 저장
 *  - 감정 · 수정: 들은 그대로 저장 ("3745 감정 임신" · "3745 수정 1624")
 *  - 처치 계열: 처치 · 피지 · 주사 · 사이더 · 지엔 ("3745 처치 피지" · "8787 주사 지엔")
 *  - 비육 · 분만: "1234 비육" · "5678 분만 암"
 *  - 일정: "일정 내일 오후 3시 치과" → "📅 [일정] 내일 오후 3시 치과" (앞·뒤·중간)
 *  - 농장 [이름] / 농장 해제 / 전체 농장: 활성 농장 전환 (parseFarmCommand — app.ts 가 명령으로 처리)
 */
export const SMART_COMMANDS = ["감정", "수정", "처치", "피지", "주사", "사이더", "지엔", "비육", "분만"]

/** Korean wake words / digits are compared without spaces ("케이 피 엔" → "케이피엔"). */
function compactKo(s: string): string {
  return (s || "").replace(/\s+/g, "")
}

/** v1.5.0 — 일정(개인 일정) 명령 단어. 문장 앞·뒤·중간 어디에 있어도 인식한다. */
const SCHEDULE_WORDS = new Set([
  "일정",
  "일정을",
  "일정은",
  "일정에",
  "일정도",
  "일정좀",
  "일정해",
  "일정해줘",
  "일정해줘요",
  "일정기록",
  "일정기록해",
  "일정기록해줘",
])

/** Does the already-normalized utterance carry the 일정 command word? */
export function isScheduleCommand(normalized: string): boolean {
  const toks = (normalized || "").trim().split(/\s+/).filter(Boolean)
  for (const t of toks) {
    if (SCHEDULE_WORDS.has(t)) return true
  }
  return false
}

/**
 * v1.5.0 — "일정 내일 오후 3시 치과" · "내일 오후 3시 치과 일정" →
 * "📅 [일정] 내일 오후 3시 치과". 일정 명령어가 없거나 본문이 비면 null.
 */
export function formatScheduleNote(normalized: string): string | null {
  const toks = (normalized || "").trim().split(/\s+/).filter(Boolean)
  let found = false
  const rest: string[] = []
  for (const t of toks) {
    if (SCHEDULE_WORDS.has(t)) {
      found = true
      continue
    }
    rest.push(t)
  }
  if (!found) return null
  const body = rest.join(" ").trim()
  return body ? `📅 [일정] ${body}` : null
}

export type FarmCommand = {type: "set"; farm: string} | {type: "reset"}

/** 농장 이름이 아닌 동작 단어 — 이런 말만 들리면 농장명으로 보지 않는다. */
const FARM_STOPWORDS = new Set([
  "해제",
  "해제해",
  "해제해줘",
  "전체",
  "리셋",
  "초기화",
  "끄기",
  "꺼",
  "켜기",
  "변경",
  "바꿔",
  "바꾸기",
  "설정",
  "모드",
  "선택",
  "없음",
  "없애",
  "취소",
])

/**
 * v1.5.0 — "농장 [이름]" · "농장 해제" · "전체 농장" 명령 파싱.
 *  - "농장 김창호" / "농장김창호" / "김창호 농장" → {type:"set", farm:"김창호"}
 *  - "농장 해제" · "농장 전체" · "전체 농장" · "농장 초기화" → {type:"reset"}
 * 숫자가 들어 있으면(예: "농장 4496"·"농장 김창호 조회 4496") 농장 명령이
 * 아니므로 null. "농장명 …" 도 제외한다.
 */
export function parseFarmCommand(raw: string): FarmCommand | null {
  // 「기록 농장 김창호」·「농장 김창호 기록해줘」처럼 기록 명령어가 붙어도 농장 명령으로 본다.
  const text = stripRecordCommands(normalizeDictation(raw)).text
  if (!text) return null
  const compact = compactKo(text)
  if (
    compact === "전체농장" ||
    compact === "전체농장으로" ||
    compact === "농장전체" ||
    compact === "농장전체로" ||
    compact === "농장해제" ||
    compact === "농장해제해" ||
    compact === "농장해제해줘" ||
    compact === "농장취소" ||
    compact === "농장리셋" ||
    compact === "농장초기화"
  ) {
    return {type: "reset"}
  }
  const toks = text.split(/\s+/).filter(Boolean)
  let farm = ""
  if (toks[0] === "농장") {
    farm = toks.slice(1).join(" ").trim()
  } else if (toks[0].indexOf("농장명") === 0) {
    return null
  } else if (text.indexOf("농장") === 0) {
    farm = text.slice(2).trim()
  } else if (toks.length >= 2 && toks[toks.length - 1] === "농장") {
    farm = toks.slice(0, -1).join(" ").trim()
  }
  if (!farm) return null
  const farmToks = farm.split(/\s+/).filter(Boolean)
  const farmC = compactKo(farm)
  if (FARM_STOPWORDS.has(farmC) || FARM_STOPWORDS.has(farmToks[farmToks.length - 1] as string)) {
    return {type: "reset"}
  }
  if (/\d/.test(farm)) return null
  if (farm.length > 20) return null
  return {type: "set", farm}
}

/** 3–4 digit cow numbers inside an already-normalized utterance. */
export function dictationNumbers(normalized: string): string[] {
  const out: string[] = []
  const re = /\d+/g
  let m: RegExpExecArray | null
  const text = normalized || ""
  while ((m = re.exec(text))) {
    const n = m[0]
    if (n.length < 3 || n.length > 4) continue
    if (out.indexOf(n) !== -1) continue
    // v1.4.0 — 숫자에 바로 붙은 단위(400m · 60km · 3분 · 500원 · 10시 …)는 개체번호가 아니다.
    const after = text.slice((m.index ?? 0) + n.length)
    if (isMeasurementSuffix(after)) continue
    out.push(n)
  }
  return out
}

/**
 * v1.4.0 — 측정 단위가 숫자 바로 뒤에 오는지 (400m, 60km, 3미터, 2분, 30초, 10시, 500원, 50%, 10마리…).
 * 한글 단위 뒤에 다른 한글이 붙으면(예: "3745 시작") 단위가 아니라고 본다.
 */
function isMeasurementSuffix(after: string): boolean {
  return /^\s*(?:(?:km|mm|cm|m)(?![a-z])|미터|킬로미터|킬로|시간|분|초|시|원|퍼센트|%|마리|두|년|월|일|개|명)(?![가-힣])/.test(after)
}

/**
 * v1.4.0 — Navigation / driving alerts that leak into the phone mic.
 * Any of these in smart mode (unless the utterance starts with a wake word)
 * blocks the utterance as chatter, even when it contains 3-digit road numbers
 * like "400m" / "300m".
 */
export const NAV_CHATTER_KEYWORDS = [
  "시속",
  "km",
  "킬로미터",
  "킬로",
  "m앞",
  "미터앞",
  "과속",
  "단속",
  "방지턱",
  "신호위반",
  "고정형",
  "이동식",
  "우회전",
  "좌회전",
  "유턴",
  "직진",
  "하이패스",
  "톨게이트",
  "어린이보호",
  "카메라",
  "제한속도",
  "안전운전",
  "교차로",
  "진출입",
  "속도위반",
  "단속구간",
  "단속지점",
  "과속방지턱",
]

/** Is the normalized utterance a navigation / road announcement? */
export function isNavigationChatter(normalized: string): boolean {
  const lower = (normalized || "").toLowerCase()
  const compact = lower.replace(/\s+/g, "")
  if (!compact) return false
  for (const kw of NAV_CHATTER_KEYWORDS) {
    if (compact.indexOf(kw) !== -1) return true
  }
  // "400 m 앞" · "300 미터 앞" · "300m 전방"
  return /\d\s*(?:m|km|미터|킬로미터)\s*(?:앞|전방)/.test(lower)
}

/** Does the utterance start with an explicit wake word (기록·메모·피클)? */
export function startsWithWakeWord(normalized: string): boolean {
  const first = ((normalized || "").trim().split(/\s+/)[0] || "").toLowerCase()
  if (!first) return false
  for (const w of WAKE_WORDS) {
    if (first.indexOf(w) === 0) return true
  }
  return false
}

/**
 * "trigger" mode: the normalized utterance must START with 기록 / 메모 / 피클.
 * Returns the body with the wake word (and the punctuation after it) removed,
 * or null when the utterance does not start with a wake word (or is empty).
 */
export function stripWakeWord(normalized: string): string | null {
  const text = (normalized || "").trim()
  if (!text) return null
  const toks = text.split(/\s+/)
  for (const w of WAKE_WORDS) {
    if (toks[0] === w) {
      const body = toks.slice(1).join(" ").trim()
      return body || null
    }
  }
  // "기록3745" — wake word glued to the digits.
  for (const w of WAKE_WORDS) {
    if (text.indexOf(w) === 0) {
      const rest = text.slice(w.length).replace(/^[\s:,-]+/, "").trim()
      if (rest && /^\d/.test(rest)) return rest
    }
  }
  return null
}

/**
 * v1.4.2 / v1.5.0 — "smart" 모드 통과 신호: 발화에 허용된 목적 명령어가 있는가?
 *
 * 통과 (SMART_COMMANDS · 일정):
 *  - 감정 · 수정 · 처치 · 피지 · 주사 · 사이더 · 지엔 · 비육 · 분만
 *  - 일정 ("일정 내일 오후 3시 치과" → 📅 [일정] …)
 * 기록 계열 명령(기록/메모/피클/저장…)은 stripRecordCommands 가 따로 처리하고,
 * 농장 [이름] 은 parseFarmCommand 로 app.ts 가 명령으로 처리한다.
 *
 * 차단 (v1.4.0 과 달라진 점):
 *  - 업무 키워드만 있는 말("8787 난산") · 숫자 둘만 있는 말("3745 1624") ·
 *    "9104 임신" · "에프" 같은 말은 명령어가 없으므로 받아쓰지 않는다.
 *  - 인사·감탄사·일상 대화("응", "그래", "밥 먹었어", "오늘 날씨 좋네")도 차단.
 */
export function hasSmartCommand(normalized: string): boolean {
  const text = (normalized || "").trim()
  if (!text) return false
  const compactLower = compactKo(text).toLowerCase()
  for (const kw of SMART_COMMANDS) {
    if (compactLower.indexOf(kw) !== -1) return true
  }
  return isScheduleCommand(text)
}

/**
 * v1.4.0 — 기록 명령어 (문장 앞·뒤·중간).
 *
 * "기록 3745 임신"(앞), "3745 임신 기록해줘"(뒤), "3745 기록 임신"(중간)
 * 모두 명확한 기록 목적 명령으로 본다. 띄어쓰기를 뗀 토큰으로 비교해
 * "기록 해줘" / "기록해줘" / "기록해 줘" 를 모두 잡는다.
 */
export const RECORD_COMMANDS: string[] = [
  "기록",
  "기록해",
  "기록해줘",
  "기록해줘요",
  "기록해요",
  "기록해라",
  "기록해놔",
  "기록해둬",
  "기록해놓아",
  "기록하자",
  "기록할게",
  "기록해주세요",
  "기록해주라",
  "기록해봐",
  "기록좀",
  "메모",
  "메모해",
  "메모해줘",
  "메모해줘요",
  "메모해요",
  "메모해라",
  "메모해놔",
  "메모해둬",
  "메모해놓아",
  "메모하자",
  "메모할게",
  "메모해주세요",
  "메모해주라",
  "메모해봐",
  "메모좀",
  "저장",
  "저장해",
  "저장해줘",
  "저장해줘요",
  "저장해요",
  "저장해라",
  "저장해놔",
  "저장해둬",
  "저장해놓아",
  "저장하자",
  "저장할게",
  "저장해주세요",
  "저장해주라",
  "저장해봐",
  "저장좀",
  "피클",
  "피클해",
  "피클해줘",
  "피클해줘요",
  "피클해요",
  "피클해놔",
  "피클해둬",
  "피클하자",
  "피클할게",
]

/**
 * v1.6.0 — "메모 …" 명령 계열(메모·메모해·메모해줘 …, STT 오인식 "매모" 포함).
 * 이 명령어로 받아쓴 말은 현장 기록(notes)과 섞지 않고 별도 메모 모음(memos)에
 * 모은다. 문장 앞("메모 우유 사기")·뒤("우유 사기 메모해") 어디에 있어도 메모다.
 */
export const MEMO_COMMAND_WORDS: string[] = [
  "메모",
  "메모해",
  "메모해줘",
  "메모해줘요",
  "메모해요",
  "메모해라",
  "메모해놔",
  "메모해둬",
  "메모해놓아",
  "메모하자",
  "메모할게",
  "메모해주세요",
  "메모해주라",
  "메모해봐",
  "메모좀",
  "매모",
  "매모해",
  "매모해줘",
  "매모해줘요",
  "매모해요",
  "매모해라",
  "매모해놔",
  "매모해둬",
  "매모해놓아",
  "매모하자",
  "매모할게",
  "매모해주세요",
  "매모해주라",
  "매모해봐",
  "매모좀",
]

const MEMO_COMMAND_SET = new Set<string>(MEMO_COMMAND_WORDS)
const RECORD_COMMAND_SET = new Set<string>([...RECORD_COMMANDS, ...MEMO_COMMAND_WORDS])

export interface RecordStrip {
  text: string
  found: boolean
  /** v1.6.0 — the matched record command was the 메모 command family → memo collection. */
  memo: boolean
}

/**
 * v1.4.0 — remove record commands wherever they sit (앞·뒤·중간) from an
 * already-normalized utterance and return the memo body.
 *  - `found` tells whether a record command was spoken (even with no body left).
 *  - `text` is "" when the utterance was only command words (본문이 비면 무시).
 */
export function stripRecordCommands(normalized: string): RecordStrip {
  const source = (normalized || "").trim()
  if (!source) return {text: "", found: false, memo: false}
  const tokens = source.split(/\s+/).filter(Boolean)
  const out: string[] = []
  let found = false
  let memo = false
  let i = 0
  while (i < tokens.length) {
    let matched = 0
    let glued = ""
    for (let k = Math.min(3, tokens.length - i); k >= 1; k -= 1) {
      const joined = tokens.slice(i, i + k).join("")
      if (RECORD_COMMAND_SET.has(joined)) {
        matched = k
        if (MEMO_COMMAND_SET.has(joined)) memo = true
        break
      }
      // "기록3745" — a record command glued to the following digits.
      if (k === 1) {
        for (const w of WAKE_WORDS) {
          if (joined.indexOf(w) === 0 && /^\d/.test(joined.slice(w.length))) {
            glued = joined.slice(w.length)
            matched = -1
            if (w === "메모" || w === "매모") memo = true
            break
          }
        }
        if (matched === -1) break
      }
    }
    if (matched === -1) {
      found = true
      tokens[i] = glued
      continue
    }
    if (matched > 0) {
      found = true
      i += matched
      continue
    }
    out.push(tokens[i] as string)
    i += 1
  }
  return {text: out.join(" ").trim(), found, memo}
}

/**
 * Decide what one final utterance contributes to the dictation notes.
 * Returns the text to save, or null when the filter blocks it.
 *   - 기록 명령어(앞·뒤·중간: 기록/메모/피클/저장…)는 어느 필터에서도 명확한 명령 —
 *     명령어만 지운 메모 본문을 저장하고, 본문이 비면 null.
 *   - trigger: only with a wake word / 기록 명령어; the wake word is stripped
 *   - smart (v1.4.2 · v1.5.0 default): 기록 명령어 · 감정 · 수정 · 처치(피지·주사·
 *     사이더·지엔) · 비육 · 분만 · 일정 명령어가 든 발화만 통과. 그 외는 모두 차단.
 *   - all: every utterance (기록 명령어가 있으면 그 명령어만 지우고 저장)
 *   - 일정 명령은 어느 필터든 "📅 [일정] 본문" 으로 저장한다.
 *
 * v1.5.1 — 이 반환값이 곧 "안경에 보여도 되는 말"이다. 안경 머리글의 듣는 중
 * 미리보기(interim)는 이 함수를 통과해 반환된 문구만 띄우고, null(잡담)이면
 * 안경 화면을 아예 바꾸지 않는다.
 */
/** v1.6.0 — which collection a dictated line belongs to (memo vs farm record). */
export type DictationKind = "memo" | "record"

export interface DictationResult {
  kind: DictationKind
  text: string
}

/**
 * v1.6.0 — classify one final utterance like filterDictation, and say whether
 * it belongs to the separate 🗒 메모 모음 ("메모 …" command family) or the 📝 현장
 * 기록 모음 (기록·감정·수정·처치·비육·분만·📅 일정). Returns null when filtered.
 */
export function classifyDictation(spoken: string, filter: DictateFilter): DictationResult | null {
  const text = normalizeDictation(spoken)
  if (!text) return null
  // v1.4.0 — 내비게이션/운전 안내(시속·km·과속·단속·우회전…)는 숫자가 있어도 잡담.
  // 명시적 호출어(기록/메모/피클)로 시작한 발화만 예외.
  if (filter === "smart" && !startsWithWakeWord(text) && isNavigationChatter(text)) return null
  const stripped = stripRecordCommands(text)
  if (stripped.found) {
    const body = stripped.text
    if (!body) return null
    // v1.6.0 — 메모 명령(메모·메모해… 어디에 있든)은 별도 메모 모음으로.
    if (stripped.memo) return {kind: "memo", text: body}
    // v1.5.0 — "기록 일정 내일 3시 약속" → "📅 [일정] 내일 3시 약속"
    if (isScheduleCommand(body)) {
      const formatted = formatScheduleNote(body)
      return formatted ? {kind: "record", text: formatted} : null
    }
    return {kind: "record", text: body}
  }
  if (filter === "all") {
    // v1.5.0 — 전부 받아쓰기에서도 일정 명령은 일정 메모 형식으로 저장.
    if (isScheduleCommand(text)) {
      const formatted = formatScheduleNote(text)
      return formatted ? {kind: "record", text: formatted} : null
    }
    return {kind: "record", text}
  }
  if (filter === "trigger") return null
  // smart (v1.4.2 · v1.5.0): 목적 명령어(감정·수정·처치·피지·주사·사이더·지엔·비육·분만·일정)만 통과.
  if (!hasSmartCommand(text)) return null
  if (isScheduleCommand(text)) {
    const formatted = formatScheduleNote(text)
    return formatted ? {kind: "record", text: formatted} : null
  }
  return {kind: "record", text}
}

/** v1.6.0 — is this utterance a "메모 …" command (whatever the filter)? */
export function isMemoCommand(raw: string): boolean {
  const text = normalizeDictation(raw)
  if (!text) return false
  const stripped = stripRecordCommands(text)
  return stripped.found && stripped.memo && stripped.text.length > 0
}

export function filterDictation(spoken: string, filter: DictateFilter): string | null {
  const r = classifyDictation(spoken, filter)
  return r ? r.text : null
}

// ---------------------------------------------------------------------------
// v1.1.0 — 개체 이력 음성 조회 / 이력 화면 닫기
// ---------------------------------------------------------------------------

/**
 * "조회 3745" · "3745 조회" · "이력 3745" · "3745 이력" · "3745번" · "소 3745" ·
 * "농장명 4496" · (단독) "3745" — 개체 이력 조회 요청.
 * v1.4.1 — 음성인식 오인식 발음도 조회로 본다: "8787 좋해" · "좋해 3745" · "3745 조해" ·
 * "조희 3745" · "조혜 3745" · "조에 3745" · "조웨 3745" · "이녁 3745" · "3745 이려" 등
 * ("좋아해"는 일상어라 제외).
 *
 *  - explicit: 조회/이력/검색/번/소 또는 농장명 같은 명시적 신호가 있음.
 *  - explicit=false: 4자리 숫자만 말한 경우(앱이 체크리스트에 없을 때만 조회).
 */
export interface CowLookup {
  number: string
  farm: string | null
  explicit: boolean
}

// v1.4.1 — 안경 마이크 음성인식이 "조회"를 "좋해"처럼 잘못 듣는 경우(사용자 제보:
// "조회를 좋해 라고 잘못듣네")와 "이력"·"검색"·"찾아"의 흔한 오인식 발음을 함께
// 조회 신호로 본다. 단, "좋아해" 같은 일상어는 넣지 않는다(포함하지 않음).
const LOOKUP_WORDS = [
  "조회",
  "이력",
  "검색",
  "찾아",
  // '조회' 오인식
  "좋해",
  "조해",
  "조희",
  "조혜",
  "조에",
  "조웨",
  "조히",
  // '이력' 오인식
  "이녁",
  "이려",
  "이렉",
  // '검색' 오인식
  "검새",
  // '찾아' 오인식
  "차자",
  "찻아",
]

export function parseCowLookup(raw: string, farmNames?: string[]): CowLookup | null {
  const {compact, spaced} = compactOf(raw)
  if (!compact) return null
  const numbers = extractNumbers(spaced)
  if (numbers.length === 0) return null

  // 농장명이 함께 들리면 그 농장으로 좁힌다 ("농장명 4496").
  let farm: string | null = null
  for (const f of farmNames || []) {
    const fc = (f || "").replace(/\s+/g, "").toLowerCase()
    if (fc && compact.indexOf(fc) !== -1) {
      farm = f
      break
    }
  }

  const number = numbers[numbers.length - 1] as string
  let explicit = false
  for (const w of LOOKUP_WORDS) {
    if (compact.indexOf(w) !== -1) {
      explicit = true
      break
    }
  }
  if (!explicit && compact.indexOf(number + "번") !== -1) explicit = true
  if (!explicit) {
    // "소 3745" / "소번호 3745" / "소3745"
    const toks = spaced.split(/\s+/)
    for (let i = 0; i < toks.length - 1; i++) {
      if ((toks[i] === "소" || toks[i] === "소번호") && /^\d{3,4}$/.test(toks[i + 1] as string)) {
        explicit = true
        break
      }
    }
    if (!explicit && (compact.indexOf("소번호" + number) !== -1 || compact.indexOf("소" + number) !== -1)) explicit = true
  }
  if (!explicit && farm) explicit = true

  const bare = compact === number
  if (!explicit && !bare) return null
  return {number, farm, explicit}
}

/** 이력 보기 화면을 닫는 말 ("닫아" · "목록" · "체크리스트" · "복귀"). */
const HISTORY_CLOSE_PHRASES = [
  "닫아",
  "닫기",
  "닫어",
  "닫아줘",
  "닫아요",
  "목록",
  "목록으로",
  "목록복귀",
  "체크리스트",
  "체크리스트로",
  "복귀",
  "복귀해",
  "복귀해줘",
  "뒤로",
  "뒤로가",
  "뒤로가기",
  "나가",
  "나가기",
  "그만",
  "화면닫아",
]

// ---------------------------------------------------------------------------
// v1.6.1 — 체크리스트 번호순 정렬 · 원래 순서 복구
// ---------------------------------------------------------------------------

/** v1.6.1 — `=== 1동 ===` / `=== 김재연 ===` group divider line inside a checklist. */
export function isGroupDivider(text: string): boolean {
  const t = (text || "").trim()
  if (t.length < 7 || !/^={2,}/.test(t) || !/={2,}$/.test(t)) return false
  const inner = t.replace(/^=+/, "").replace(/=+$/, "").trim()
  return inner.length > 0 && inner.replace(/=/g, "").trim().length > 0
}

/**
 * v1.6.1 — the number a checklist item sorts by.
 *  - cow ear tag "1723 0725 0": the middle 4 digits are the 개체번호 (same as cowdb mid4) → 725
 *  - "☐ 1동 · 0750" / "2008 수정" / "8787": the first 3–4 digit number in the line → 750 / 2008 / 8787
 *  - divider lines ("=== 1동 ===") and lines without a 3–4 digit number → null
 */
export function extractSortNumber(text: string): number | null {
  const raw = (text || "").trim()
  if (!raw || isGroupDivider(raw)) return null
  // Leading checkbox / bullet mark (☐ · [ ] · ✓) is not part of the number.
  const body = raw.replace(/^(?:[-*•·▪◦]\s*)?(?:\[[^\]]{0,2}\]\s*|[☐□○◻◇☑✓✔■●]\s*)/, "")
  const parts = body.split(/\s+/).filter(Boolean)
  // Cow ear tag "1723 0725 0" → the second (middle) 4-digit group.
  if (parts.length >= 2) {
    const first = parts[0] as string
    const second = parts[1] as string
    if (/^\d{3,4}$/.test(first) && /^\d{4}$/.test(second)) return Number(second)
  }
  // Otherwise the first 3–4 digit number anywhere in the line.
  const re = /\d+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(body))) {
    const n = m[0]
    if (n.length >= 3 && n.length <= 4) return Number(n)
  }
  return null
}

export interface ChecklistSortResult<T> {
  items: T[]
  /** Items that had a sortable number. */
  numbered: number
  /** True when the resulting order differs from the input order. */
  changed: boolean
}

/**
 * v1.6.1 — sort checklist items in ascending numeric order (0043 < 0750 < 2008 < 5042).
 * `=== 1동 ===` / `=== 김재연 ===` divider lines stay exactly where they are and only the
 * items inside each group are sorted. Non-numeric items in a group go to that group's
 * end, keeping their original relative order (stable sort).
 */
export function sortChecklistByNumber<T extends {text: string}>(items: T[]): ChecklistSortResult<T> {
  const src = Array.isArray(items) ? items : []
  const out: T[] = []
  let numbered = 0
  let changed = false
  let i = 0
  while (i < src.length) {
    const item = src[i] as T
    if (isGroupDivider(item.text)) {
      out.push(item)
      i += 1
      continue
    }
    const block: T[] = []
    while (i < src.length && !isGroupDivider((src[i] as T).text)) {
      block.push(src[i] as T)
      i += 1
    }
    const rows = block.map((it, idx) => ({it, idx, n: extractSortNumber(it.text)}))
    const numeric = rows.filter((r): r is {it: T; idx: number; n: number} => r.n !== null)
    numbered += numeric.length
    numeric.sort((a, b) => a.n - b.n || a.idx - b.idx)
    const others = rows.filter((r) => r.n === null)
    const ordered = [...numeric, ...others].map((r) => r.it)
    for (let k = 0; k < ordered.length; k++) {
      if (ordered[k] !== block[k]) changed = true
    }
    for (const it of ordered) out.push(it)
  }
  return {items: out, numbered, changed}
}

export function isHistoryClose(raw: string): boolean {
  const {compact} = compactOf(raw)
  if (!compact) return false
  if (HISTORY_CLOSE_PHRASES.indexOf(compact) !== -1) return true
  if (compact.length <= 8) {
    if (compact.indexOf("닫") === 0) return true
    if (compact.indexOf("복귀") === 0) return true
    if (compact.indexOf("목록") === 0 && compact.length <= 6) return true
  }
  if (compact.indexOf("체크리스트") !== -1 && compact.length <= 12) return true
  return false
}
