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
const CLEAR_BOARD_PHRASES = ["새로시작", "전체삭제", "모두지워", "다지워", "화면비워", "메모비워", "초기화"]

// v1.2.0 — 자동 스크롤 제어 ("스크롤 멈춰" / "스크롤 켜" / "다음" / "다시 처음").
const SCROLL_OFF_PHRASES = ["스크롤멈춰", "스크롤멈춤", "스크롤꺼", "스크롤정지", "스크롤중지", "자동스크롤꺼", "자동스크롤멈춰", "스크롤하지마"]
const SCROLL_ON_PHRASES = ["스크롤켜", "스크롤시작", "스크롤다시", "자동스크롤켜", "스크롤재시작"]
const SCROLL_NEXT_PHRASES = ["다음", "다음줄", "스크롤다음", "스크롤내려", "다음내용", "다음줄로"]
const SCROLL_TOP_PHRASES = ["다시처음", "처음으로", "처음부터", "다시처음부터", "맨위", "맨위로", "맨처음", "스크롤처음", "처음"]

/** v1.2.0 — is this control command a scroll command? */
export function isScrollCommand(cmd: DictateCommand): cmd is "scrollOff" | "scrollOn" | "scrollNext" | "scrollTop" {
  return cmd === "scrollOff" || cmd === "scrollOn" || cmd === "scrollNext" || cmd === "scrollTop"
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
export const WAKE_WORDS = ["기록", "메모", "피클"]

/** Farm / livestock words that mark real field speech in "smart" mode. */
export const SMART_KEYWORDS = [
  "임신",
  "공태",
  "무발정",
  "피지",
  "재감정",
  "수정",
  "유산",
  "분만",
  "치료",
  "주사",
  "난포",
  "황체",
  "sf",
  "f",
]

/** STT often hears the Latin letters at the end of a line as Korean syllable names. */
const KEYWORD_ALIASES: Record<string, string[]> = {
  sf: ["에스에프"],
  f: ["에프"],
}

/** 3–4 digit cow numbers inside an already-normalized utterance. */
export function dictationNumbers(normalized: string): string[] {
  const out: string[] = []
  const re = /\d+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(normalized || ""))) {
    const n = m[0]
    if (n.length >= 3 && n.length <= 4 && out.indexOf(n) === -1) out.push(n)
  }
  return out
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

/** "smart" mode: a 3–4 digit cow number or a farm keyword is in the utterance. */
export function hasDictationSignal(normalized: string): boolean {
  const text = (normalized || "").trim()
  if (!text) return false
  if (dictationNumbers(text).length > 0) return true
  const lower = text.toLowerCase()
  const toks = lower.split(/\s+/)
  for (const kw of SMART_KEYWORDS) {
    if (/^[a-z]+$/.test(kw)) {
      if (toks.indexOf(kw) !== -1) return true
      const aliases = KEYWORD_ALIASES[kw]
      if (aliases && aliases.some((a) => lower.indexOf(a) !== -1)) return true
    } else if (lower.indexOf(kw) !== -1) {
      return true
    }
  }
  return false
}

/**
 * Decide what one final utterance contributes to the dictation notes.
 * Returns the text to save, or null when the filter blocks it.
 *   - trigger: only with a wake word; the wake word is stripped
 *   - smart: only with a cow number or farm keyword (text kept as heard)
 *   - all: every utterance
 */
export function filterDictation(spoken: string, filter: DictateFilter): string | null {
  const text = normalizeDictation(spoken)
  if (!text) return null
  if (filter === "all") return text
  if (filter === "trigger") return stripWakeWord(text)
  return hasDictationSignal(text) ? text : null
}

// ---------------------------------------------------------------------------
// v1.1.0 — 개체 이력 음성 조회 / 이력 화면 닫기
// ---------------------------------------------------------------------------

/**
 * "조회 3745" · "3745 조회" · "이력 3745" · "3745 이력" · "3745번" · "소 3745" ·
 * "농장명 4496" · (단독) "3745" — 개체 이력 조회 요청.
 *
 *  - explicit: 조회/이력/검색/번/소 또는 농장명 같은 명시적 신호가 있음.
 *  - explicit=false: 4자리 숫자만 말한 경우(앱이 체크리스트에 없을 때만 조회).
 */
export interface CowLookup {
  number: string
  farm: string | null
  explicit: boolean
}

const LOOKUP_WORDS = ["조회", "이력", "검색", "찾아"]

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
