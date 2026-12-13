/**
 * Plain-text helpers for email bodies. Received email is untrusted: it is
 * only ever stored and shown as text (never rendered as HTML).
 */

const MAX_BODY = 20_000

/** Rough HTML → text for emails that arrive without a text part. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/** Normalise line endings, trim, cap the length. */
export function cleanText(text: string): string {
  const t = text.replace(/\r\n?/g, "\n").replace(/ /g, " ").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim()
  return t.length > MAX_BODY ? `${t.slice(0, MAX_BODY)}\n…` : t
}

/* Where the quoted history of a reply starts, in the common clients. */
const QUOTE_STARTS: RegExp[] = [
  /^On\b[^\n]{0,300}(\n[^\n]{0,300})?\bwrote:\s*$/m,      // Gmail, Apple Mail (may wrap to 2 lines)
  /^Le\b[^\n]{0,300}a écrit\s*:\s*$/m,
  /^-{2,}\s*Original Message\s*-{2,}\s*$/im,                // Outlook classic
  /^_{20,}\s*$/m,                                            // Outlook web divider
  /^From:\s[^\n]+\n(Sent|Date):\s/im,                        // Outlook headers block
  /^>[^\n]*(\n>[^\n]*)*\s*$/m,                               // trailing ">" quote block
]

/** The new part of a reply: everything before the quoted history. Falls
 *  back to the whole text if trimming would leave nothing. */
export function stripQuoted(text: string): string {
  let cut = text.length
  for (const re of QUOTE_STARTS) {
    const m = re.exec(text)
    if (m && m.index < cut && m.index > 0) cut = m.index
  }
  const fresh = text.slice(0, cut).trim()
  return fresh || text.trim()
}

/** "Jane Doe <jane@x.com>" | "jane@x.com" → { email, name }. */
export function parseAddress(raw: string | null | undefined): { email: string; name: string | null } {
  const s = String(raw ?? "").trim()
  const m = /^(.*)<([^>]+)>\s*$/.exec(s)
  if (m) {
    const name = m[1].trim().replace(/^"|"$/g, "").trim()
    return { email: m[2].trim().toLowerCase(), name: name || null }
  }
  return { email: s.toLowerCase(), name: null }
}

/** One-line preview for the thread list. */
export const previewOf = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 160)
