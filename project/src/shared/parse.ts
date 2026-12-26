/**
 * Checklist parsing and notification matching.
 *
 * Runs in the background JSContext (bare JS engine — no DOM, no Node APIs),
 * so this file sticks to plain ECMAScript.
 */

export interface ParsedLine {
  text: string
  done: boolean
}

export interface ParsedChecklist {
  heading: string | null
  lines: ParsedLine[]
}

export interface ParsedNotification {
  title: string
  items: ParsedLine[]
}

const MAX_ITEMS = 300

// "[x] ", "[✓] ", "☑ ", "☑" — a line already checked
const DONE_MARK = /^\s*(?:[-*•·▪◦]\s*)?(?:\[(?:x|X|v|V|✓|✔|o|O)\]\s*|[☑✓✔■●]\s*)/
// "[ ] ", "☐ ", "□ " — an unchecked checkbox
const TODO_MARK = /^\s*(?:[-*•·▪◦]\s*)?(?:\[\s*\]\s*|[☐□○◻◇]\s*)/
// "1. ", "2) ", "- ", "• "
const LIST_MARK = /^\s*(?:\d{1,3}[.)]\s+|[-*•·▪◦]\s+)/
// "# 제목"
const HEADING_MARK = /^#{1,6}\s+/

const GENERIC_TITLE = /^(pickle|피클|픽클)(\s*(알림|notification))?$/i
const DEFAULT_TITLE = "피클 체크리스트"

function cleanText(s: string): string {
  return s.replace(/\u200B/g, "").replace(/\uFEFF/g, "").replace(/\s+/g, " ").trim()
}

/** Parse plain text (one item per line) into checklist lines. */
export function parseChecklist(input: string): ParsedChecklist {
  const normalized = (input || "").replace(/\r\n?/g, "\n")
  const lines: ParsedLine[] = []
  let heading: string | null = null

  for (const raw of normalized.split("\n")) {
    let line = raw.replace(/\u200B/g, "").replace(/\uFEFF/g, "").trim()
    if (!line) continue

    if (HEADING_MARK.test(line)) {
      const h = cleanText(line.replace(HEADING_MARK, ""))
      if (h && !heading) heading = h
      continue
    }
    // markdown table divider rows (|---|---|)
    if (/^[\s|:-]+$/.test(line)) continue

    let done = false
    if (DONE_MARK.test(line)) {
      done = true
      line = line.replace(DONE_MARK, "")
    } else if (TODO_MARK.test(line)) {
      line = line.replace(TODO_MARK, "")
    } else if (LIST_MARK.test(line)) {
      line = line.replace(LIST_MARK, "")
    }

    // markdown table row "| a | b |" → "a · b"
    if (line.indexOf("|") !== -1) {
      const cells = line
        .split("|")
        .map((c) => cleanText(c))
        .filter((c) => c.length > 0)
      line = cells.join(" · ")
    }

    line = cleanText(line)
    if (!line) continue
    lines.push({text: line, done})
    if (lines.length >= MAX_ITEMS) break
  }

  return {heading, lines}
}

interface JsonLike {
  title?: unknown
  items?: unknown
  text?: unknown
  lines?: unknown
  done?: unknown
}

function linesFromJsonValue(value: unknown): {title: string | null; lines: ParsedLine[]} | null {
  const list: unknown[] | null = Array.isArray(value)
    ? value
    : value && typeof value === "object" && Array.isArray((value as JsonLike).items)
      ? ((value as JsonLike).items as unknown[])
      : value && typeof value === "object" && Array.isArray((value as JsonLike).lines)
        ? ((value as JsonLike).lines as unknown[])
        : null
  if (!list) return null

  const lines: ParsedLine[] = []
  for (const entry of list) {
    if (typeof entry === "string") {
      const parsed = parseChecklist(entry)
      for (const l of parsed.lines) lines.push(l)
    } else if (entry && typeof entry === "object") {
      const o = entry as JsonLike
      const text = cleanText(typeof o.text === "string" ? o.text : "")
      if (text) lines.push({text, done: o.done === true})
    }
    if (lines.length >= MAX_ITEMS) break
  }
  let title: string | null = null
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const t = (value as JsonLike).title
    if (typeof t === "string" && t.trim()) title = cleanText(t)
  }
  return {title, lines}
}

/** Parse a notification title + body into a list. */
export function parseNotification(rawTitle: string, rawContent: string): ParsedNotification {
  const title = cleanText(rawTitle || "")
  const content = (rawContent || "").replace(/\r\n?/g, "\n").trim()

  // Some senders put a JSON payload in the body: {"title": "...", "items": [...]}
  if (content && (content[0] === "{" || content[0] === "[")) {
    try {
      const json = JSON.parse(content) as unknown
      const fromJson = linesFromJsonValue(json)
      if (fromJson && fromJson.lines.length > 0) {
        const generic = GENERIC_TITLE.test(title)
        const listTitle = fromJson.title || (!generic ? title : "") || DEFAULT_TITLE
        return {title: listTitle, items: fromJson.lines}
      }
    } catch {
      // not JSON — fall through to plain-text parsing
    }
  }

  const fromContent = parseChecklist(content)
  const fromTitle = parseChecklist(title)

  let items = fromContent.lines
  let heading = fromContent.heading
  if (items.length === 0) {
    items = fromTitle.lines
    heading = heading || fromTitle.heading
  }
  if (items.length === 0 && content) {
    const single = cleanText(content)
    if (single) items = [{text: single, done: false}]
  }

  const generic = GENERIC_TITLE.test(title)
  const listTitle = heading || (!generic ? title : "") || DEFAULT_TITLE
  return {title: listTitle, items}
}

export type MatchKind = "app" | "keyword" | null

function includesAny(haystack: string, needles: string[]): boolean {
  const h = haystack.toLowerCase()
  for (const raw of needles) {
    const k = (raw || "").trim().toLowerCase()
    if (k && h.indexOf(k) !== -1) return true
  }
  return false
}

/** Is this phone notification one we should show on the glasses? */
export function matchNotification(
  app: string,
  packageName: string,
  title: string,
  content: string,
  settings: {apps: string[]; keywords: string[]},
): MatchKind {
  const appHay = `${app || ""} ${packageName || ""}`
  if (includesAny(appHay, settings.apps)) return "app"
  const body = `${title || ""}\n${content || ""}`
  if (includesAny(body, settings.keywords)) return "keyword"
  return null
}
