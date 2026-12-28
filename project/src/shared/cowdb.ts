/**
 * 개체 이력 DB (v1.1.0) — 번식개체 장부에서 뽑은 경량 개체 목록.
 *
 * Runs in the background JSContext (bare JS engine — no DOM, no Node APIs),
 * so this file sticks to plain ECMAScript.
 *
 * DB 스키마 (짧은 키로 용량 경량화):
 *   {"updatedAt": "...", "cows": [
 *     {"id": "...", "f": "농장명", "n": "1234", "full": "1101 1234 1",
 *      "ai": "2026-12-26", "r": 2, "p": "수정완료", "k": "9001", "m": "A동"}
 *   ]}
 *  - f: 농장명 · n: 가운데 4자리 개체번호 · full: 이력번호 전체 표기
 *  - ai: 마지막 수정일(YYYY-MM-DD) · r: 수정차수 · p: 상태(임신/재확인/공태/
 *        수정완료/수정대기/미감정/수정예정/…) · k: KPN · m: 특이사항
 *
 * 이 파일의 개체 정보는 폰 UI에서 파일/붙여넣기로 불러와 session.storage에만
 * 저장된다(공개 저장소·번들에는 넣지 않는다).
 */

export interface CowRecord {
  id: string
  /** 농장명 */
  f: string
  /** 가운데 4자리 개체번호 */
  n: string
  /** 이력번호 전체 표기 ("1101 1234 1") */
  full: string
  /** 마지막 수정일 YYYY-MM-DD (없으면 "") */
  ai: string
  /** 수정차수 (모르면 0) */
  r: number
  /** 상태 라벨 (수정완료 · 임신 · 재확인 · 공태 · 수정대기 · 미감정 · 수정예정 …) */
  p: string
  /** KPN (정액번호) */
  k: string
  /** 특이사항 (메모) */
  m: string
}

export interface CowDb {
  updatedAt: string
  cows: CowRecord[]
}

export type CowDbParse = {ok: true; db: CowDb} | {ok: false; error: string}

function str(v: unknown): string {
  if (v === null || v === undefined) return ""
  return String(v).trim()
}

function mid4(tag: string): string {
  const parts = tag.split(/\s+/).filter(Boolean)
  if (parts.length >= 2 && parts[1].length === 4) return parts[1]
  const digits = tag.replace(/\s+/g, "")
  return digits.length >= 8 ? digits.slice(4, 8) : digits
}

/** Parse the cow-DB JSON text (file or paste). Tolerant of number/string mix-ups. */
export function parseCowDb(text: string): CowDbParse {
  const raw = (text || "").trim()
  if (!raw) return {ok: false, error: "DB 내용이 비어 있습니다"}
  let doc: unknown
  try {
    doc = JSON.parse(raw)
  } catch {
    return {ok: false, error: "JSON 형식이 아닙니다"}
  }
  const list: unknown[] | null = Array.isArray(doc)
    ? (doc as unknown[])
    : doc && typeof doc === "object" && Array.isArray((doc as {cows?: unknown}).cows)
      ? ((doc as {cows: unknown[]}).cows as unknown[])
      : null
  if (!list) return {ok: false, error: "개체 목록(cows)이 없습니다"}

  const cows: CowRecord[] = []
  const seen = new Set<string>()
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    const o = entry as Record<string, unknown>
    const full = str(o.full) || str(o.tag)
    const n = str(o.n) || mid4(full)
    const id = str(o.id) || `${str(o.f)}_${n}`
    if (!n) continue
    if (seen.has(id)) continue
    seen.add(id)
    const rNum = Number(o.r)
    cows.push({
      id,
      f: str(o.f) || str(o.farm),
      n,
      full,
      ai: str(o.ai) || str(o.aiDate),
      r: Number.isFinite(rNum) && rNum > 0 ? Math.floor(rNum) : 0,
      p: str(o.p) || str(o.preg),
      k: str(o.k) || str(o.kpn),
      m: str(o.m) || str(o.note),
    })
  }
  if (cows.length === 0) return {ok: false, error: "불러올 개체가 없습니다"}
  return {ok: true, db: {updatedAt: str((doc as {updatedAt?: unknown}).updatedAt), cows}}
}

/** Farm names present in the DB (for "농장명 4496" style voice lookups). */
export function farmNamesOf(db: CowDb | null | undefined): string[] {
  if (!db) return []
  const out: string[] = []
  for (const c of db.cows) {
    if (c.f && out.indexOf(c.f) === -1) out.push(c.f)
  }
  return out
}

function stripZeros(n: string): string {
  return n.replace(/^0+(?=\d)/, "")
}

export interface CowSearchResult {
  /** Matches to show (capped at `limit`). */
  matches: CowRecord[]
  /** Total matches before the cap. */
  total: number
}

/** Find cows by 4-digit middle number (leading-zero-insensitive) + optional farm name. */
export function searchCows(db: CowDb, number: string, farm?: string | null, limit = 4): CowSearchResult {
  const q = (number || "").trim()
  if (!q) return {matches: [], total: 0}
  const qLoose = stripZeros(q)
  const farmQ = (farm || "").trim()
  let hits = db.cows.filter((c) => c.n === q || stripZeros(c.n) === qLoose)
  if (farmQ) {
    const narrowed = hits.filter((c) => c.f === farmQ || c.f.indexOf(farmQ) !== -1 || farmQ.indexOf(c.f) !== -1)
    hits = narrowed
  }
  // 최근 수정일이 있는 개체를 먼저, 같으면 농장·번호 순
  const ordered = hits.slice().sort((a, b) => {
    const ad = a.ai || ""
    const bd = b.ai || ""
    if (ad !== bd) return ad < bd ? 1 : -1
    if (a.f !== b.f) return a.f < b.f ? -1 : 1
    return a.id < b.id ? -1 : 1
  })
  return {matches: ordered.slice(0, limit), total: ordered.length}
}

function pad2(v: number): string {
  return v < 10 ? `0${v}` : `${v}`
}

/** Local date as YYYY-MM-DD. */
export function isoDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** Today (local) as YYYY-MM-DD. */
export function todayISO(now: Date = new Date()): string {
  return isoDate(now)
}

/** Whole days from `ai` (YYYY-MM-DD) to `today` (YYYY-MM-DD). null when `ai` is empty/bad. */
export function daysSince(ai: string, today: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((ai || "").trim())
  const t = /^(\d{4})-(\d{2})-(\d{2})$/.exec((today || "").trim())
  if (!m || !t) return null
  const a = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  const b = Date.UTC(Number(t[1]), Number(t[2]) - 1, Number(t[3]))
  return Math.round((b - a) / 86400000)
}

function shortDate(ai: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((ai || "").trim())
  return m ? `${Number(m[2])}/${Number(m[3])}` : "-"
}

function dayTag(ai: string, today: string): string {
  const d = daysSince(ai, today)
  if (d === null) return ""
  return d >= 0 ? `(${d}일)` : "(예정)"
}

export interface HistoryRequest {
  n: string
  farm?: string | null
  matches: CowRecord[]
  total: number
  noDb?: boolean
}

/**
 * v1.6.0 — compact one-line summary of a lookup for the phone's 🔍 조회 내역 list
 * (farm · status · KPN · last insemination date/days/round · note).
 */
export function lookupSummaryLine(matches: CowRecord[], total: number, today: string): string {
  if (!matches || matches.length === 0) return total > 0 ? `${total}건` : "등록된 개체 없음"
  if (matches.length === 1 && (total || 1) === 1) {
    const c = matches[0] as CowRecord
    const parts: string[] = []
    if (c.f) parts.push(c.f)
    parts.push(c.p || "-")
    parts.push(`KPN ${c.k || "-"}`)
    const days = dayTag(c.ai, today)
    const aiText = c.ai ? `수정 ${shortDate(c.ai)}${days ? ` ${days}` : ""}` : ""
    const roundText = c.r > 0 ? `${c.r}차` : ""
    const when = [aiText, roundText].filter(Boolean).join(" ")
    if (when) parts.push(when)
    if (c.m) parts.push(c.m)
    return parts.join(" · ")
  }
  if (matches.length === 1) {
    const c = matches[0] as CowRecord
    return `${total}건 · ${c.f || ""} ${c.p || "-"} · KPN ${c.k || "-"}`.trim()
  }
  const brief = matches.map((c) => `${c.f || ""} ${c.p || "-"} KPN ${c.k || "-"}`.trim()).join(" / ")
  return `${total || matches.length}건 · ${brief}`
}

/**
 * Lines for the glasses history view (one board text element).
 *  - no DB loaded:   "🐂 3745 · 이력 DB 없음" / "폰에서 파일 불러오기"
 *  - no match:       "🐂 3745 · 등록된 개체 없음" / "(탭 = 목록 복귀)"
 *  - 1 match:        header + 수정/KPN·감정/특이 + "(탭 = 목록 복귀)"
 *  - 2–4 matches:    header + 2 lines per cow
 */
export function historyLines(req: HistoryRequest, today: string): string[] {
  const n = (req.n || "").trim()
  if (req.noDb) {
    return [`🐂 ${n} · 이력 DB 없음`, "폰에서 파일 불러오기"]
  }
  const total = req.total || req.matches.length
  if (req.matches.length === 0) {
    return [`🐂 ${n} · 등록된 개체 없음`, "(탭 = 목록 복귀)"]
  }
  if (req.matches.length === 1 && total === 1) {
    const c = req.matches[0] as CowRecord
    const full = (c.full || "").trim().replace(/\s+/g, "-")
    const head = `🐂 ${c.n} · ${c.f}${full ? ` (${full})` : ""}`
    const days = dayTag(c.ai, today)
    const aiPart = c.ai ? `${c.ai}${days ? ` ${days}` : ""}` : "-"
    const roundPart = c.r > 0 ? ` · ${c.r}차` : ""
    const kpnPart = `KPN: ${c.k || "-"}`
    const statPart = `감정: ${c.p || "-"}`
    const noteLine = `특이: ${c.m || "-"}`
    return [head, `수정: ${aiPart}${roundPart}`, `${kpnPart} · ${statPart}`, noteLine, "(탭 = 목록 복귀)"]
  }
  const lines: string[] = [`🐂 ${n} · ${total}건 · 탭=복귀`]
  for (const c of req.matches) {
    const d = c.ai ? `${shortDate(c.ai)}${dayTag(c.ai, today)}` : "-"
    const roundPart = c.r > 0 ? ` ${c.r}차` : ""
    lines.push(`${c.f} ${c.n} · ${d}${roundPart}`)
    const kpnPart = `KPN ${c.k || "-"}`
    const statPart = c.p || "-"
    lines.push(`${kpnPart} · ${statPart}${c.m ? ` · ${c.m}` : ""}`)
  }
  return lines
}
