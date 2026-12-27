/**
 * v1.2.0 — glasses auto-scroll engine (shared by 체크리스트 · 실시간 번역).
 * v1.2.0 — wider rows: the line width is measured in G2 width units
 *   (Korean/CJK glyph = 2, ASCII letter/digit/space = 1) with a row budget
 *   of LINE_MAX_UNITS = 54 → Korean-only ≈ 27 chars, English/numbers ≈ 54,
 *   mixed text ≈ 35–45 chars — filling the glasses width without letting the
 *   host re-wrap a row into extra lines.
 * v1.3.0 — 한 화면 줄 수 최대화: the canvas height (288px) is used in full and
 *   the number of rows is no longer capped at 4. The host's real
 *   `textLayout[id].capacity` (from render(..., {includeTextLayout:true})) is
 *   used when it arrives; otherwise the G2 default is 7 rows total (1 header +
 *   6 body rows). The phone can also pin 5/6/7/8 rows per screen.
 *
 * Runs in the background JSContext (bare JS engine — no DOM, no Node APIs),
 * so this file sticks to plain ECMAScript.
 *
 *  - wrapText: word-wrap long text into glasses rows, splitting over-long
 *    words (URL, digit runs) by character so nothing is clipped.
 *  - scrollInfoFor: sliding-window math for a wrapped row list — a viewport of
 *    N rows, stepping one row per tick, looping back to the top at the end.
 *  - SCROLL_INTERVAL_MS: phone-selectable speeds (느리게 4초 / 보통 2.5초 / 빠르게 1.5초).
 */

export type ScrollSpeed = "slow" | "normal" | "fast"

export const SCROLL_SPEEDS: ScrollSpeed[] = ["slow", "normal", "fast"]

/** Delay between two scroll steps (ms) for each speed. */
export const SCROLL_INTERVAL_MS: Record<ScrollSpeed, number> = {
  slow: 4000,
  normal: 2500,
  fast: 1500,
}

export const SCROLL_SPEED_LABEL: Record<ScrollSpeed, string> = {
  slow: "느리게 4초",
  normal: "보통 2.5초",
  fast: "빠르게 1.5초",
}

export const DEFAULT_SCROLL_SPEED: ScrollSpeed = "normal"

export function normalizeScrollSpeed(value: unknown): ScrollSpeed {
  return value === "slow" || value === "normal" || value === "fast" ? value : DEFAULT_SCROLL_SPEED
}

/**
 * v1.3.0 — 한 화면 줄 수 setting shown on the phone:
 *   "auto" = host capacity when the host reports it, else the G2 maximum (7);
 *   5 / 6 / 7 / 8 = total rows on the glasses (header / [w/n] row included).
 */
export type ScreenRows = "auto" | 5 | 6 | 7 | 8

export const SCREEN_ROWS_VALUES: ScreenRows[] = ["auto", 5, 6, 7, 8]

export const SCREEN_ROWS_LABEL: Record<string, string> = {
  auto: "자동(최대)",
  5: "5줄",
  6: "6줄",
  7: "7줄",
  8: "8줄",
}

/** Default when the host does not report a capacity: G2 288px → 1 header + 6 body = 7 rows. */
export const DEFAULT_TOTAL_ROWS = 7

/** Upper bound for a host-reported capacity (defensive clamp). */
export const MAX_SCREEN_ROWS = 16

export function normalizeScreenRows(value: unknown): ScreenRows {
  const n = typeof value === "string" && value !== "auto" ? Number(value) : value
  if (n === 5 || n === 6 || n === 7 || n === 8) return n as ScreenRows
  return "auto"
}

/** Valid host capacity (rows this text box can show) or null when unusable. */
export function clampHostCapacity(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n) || n < 2) return null
  return Math.min(MAX_SCREEN_ROWS, Math.floor(n))
}

/**
 * Total rows shown on the glasses (header / progress row included).
 *  - a numeric phone setting wins (user can shrink/grow by one row on the spot)
 *  - "auto": host capacity when reported, otherwise `fallbackTotal` (7 on G2)
 */
export function resolveScreenRows(
  setting: unknown,
  hostCapacity: number | null | undefined,
  fallbackTotal: number = DEFAULT_TOTAL_ROWS,
): number {
  const s = normalizeScreenRows(setting)
  if (typeof s === "number") return s
  const cap = clampHostCapacity(hostCapacity)
  if (cap !== null) return cap
  const f = Math.floor(Number(fallbackTotal))
  if (!Number.isFinite(f) || f < 2) return DEFAULT_TOTAL_ROWS
  return Math.min(MAX_SCREEN_ROWS, f)
}

/**
 * v1.2.0 — G2 가로 폭 단위(유닛): 한글·CJK·이모지 = 2, 영문/숫자/공백 = 1.
 */
export function charWidth(ch: string): number {
  return ch.charCodeAt(0) < 0x80 ? 1 : 2
}

export function textWidth(text: string): number {
  let w = 0
  for (const ch of text) w += charWidth(ch)
  return w
}

/**
 * v1.2.0 — 한 줄(안경 가로 폭)에 들어가는 유닛 수.
 * 54유닛 = 한글만 27자 · 영문/숫자 54자 · 섞이면 35~45자.
 * (G2 board 텍스트 상자 폭 568px 기준 — 좌우 여백을 줄여 크게 쓴다.)
 */
export const LINE_MAX_UNITS = 54

/** 머리글에서 제목·배지 등을 함께 넣을지 판단하는 보수적 예산(유닛). */
export const HEADER_MAX_UNITS = 42

/**
 * Word-wrap `text` into rows that each fit `maxUnits` width units.
 *  - Explicit newlines start a new row (blank lines are dropped).
 *  - Words longer than one row (URL, long number, Korean without spaces) are
 *    split by character so nothing is ever clipped.
 */
export function wrapText(text: string, maxUnits: number = LINE_MAX_UNITS): string[] {
  const out: string[] = []
  const maxW = Math.max(8, maxUnits)
  const source = (text || "").replace(/\r\n?/g, "\n")
  const takeChars = (s: string, budget: number): string => {
    let taken = ""
    let w = 0
    for (const ch of s) {
      const cW = charWidth(ch)
      if (w + cW > budget + 1e-9) break
      taken += ch
      w += cW
    }
    return taken
  }
  for (const para of source.split("\n")) {
    const trimmed = para.trim()
    if (!trimmed) continue
    const words = trimmed.split(/\s+/).filter(Boolean)
    let row = ""
    let rowW = 0
    for (let word of words) {
      while (word) {
        const wW = textWidth(word)
        const spaceW = row ? 1 : 0
        if (rowW + spaceW + wW <= maxW) {
          row = row ? `${row} ${word}` : word
          rowW += spaceW + wW
          break
        }
        if (row && wW > maxW && rowW + spaceW < maxW) {
          // An over-long word (URL, long number, Korean without spaces): fill this row first.
          const taken = takeChars(word, maxW - rowW - spaceW)
          if (taken) {
            out.push(`${row} ${taken}`)
            word = word.slice(taken.length)
            row = ""
            rowW = 0
            continue
          }
        }
        if (row) {
          out.push(row)
          row = ""
          rowW = 0
          continue
        }
        // Empty row and the word alone is wider than a whole row → split by character.
        const taken = takeChars(word, maxW)
        if (!taken) break
        out.push(taken)
        word = word.slice(taken.length)
      }
    }
    if (row) out.push(row)
  }
  return out
}

export interface ScrollInfo {
  /** Top row currently shown (0-based index into the full wrapped row list). */
  row: number
  /** Total wrapped rows in the current glasses view. */
  rows: number
  /** Rows shown at once (viewport). */
  viewport: number
  /** Number of scroll windows (1 when everything fits on one screen). */
  windows: number
  /** 1-based current window number. */
  window: number
  /** True when the content is taller than the viewport. */
  overflow: boolean
}

/** Largest valid top-row offset for `totalRows` shown `viewportRows` at a time. */
export function scrollMaxRow(totalRows: number, viewportRows: number): number {
  return Math.max(0, totalRows - Math.max(1, viewportRows))
}

/** Sliding-window math: one row per step, the last window ends flush with the content. */
export function scrollInfoFor(totalRows: number, viewportRows: number, row: number): ScrollInfo {
  const vp = Math.max(1, viewportRows)
  const maxRow = scrollMaxRow(totalRows, vp)
  const r = Math.min(Math.max(0, Math.floor(row || 0)), maxRow)
  return {
    row: r,
    rows: totalRows,
    viewport: vp,
    windows: maxRow + 1,
    window: r + 1,
    overflow: totalRows > vp,
  }
}

/** Compact progress indicator for the glasses header, e.g. `[2/5]` ("" when not scrolling). */
export function scrollIndicator(info: ScrollInfo): string {
  return info.overflow ? `[${info.window}/${info.windows}]` : ""
}
