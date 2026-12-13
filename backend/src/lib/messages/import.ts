/**
 * Reads a contact-form bell notice back into its parts (for
 * scripts/import-contact-notifications.ts). The notice is written by
 * /store/mbs/contact as:
 *   title:       "New contact: <subject>"
 *   description: "<name> <<email>>\n[<company>\n][<phone>\n]\n<message, ≤300 chars + "…">"
 */
export type ParsedNotice = {
  subject: string; name: string; email: string; company: string | null; phone: string | null
  message: string; truncated: boolean
}

const PHONE = /^[+()\d][\d\s().+-]{6,}$/

export function parseContactNotice(title: string, description: string): ParsedNotice | null {
  const subject = title.replace(/^New contact:\s*/, "").trim()
  const text = description.replace(/\r\n?/g, "\n").replace(/\n\nReply in Admin → Messages$/, "")
  const split = text.indexOf("\n\n")
  if (!subject || split < 0) return null
  const head = text.slice(0, split).split("\n").map((l) => l.trim()).filter(Boolean)
  let message = text.slice(split + 2).trim()
  const who = /^(.*)<([^>]+@[^>]+)>$/.exec(head[0] ?? "")
  if (!who || !message) return null
  let company: string | null = null
  let phone: string | null = null
  for (const line of head.slice(1)) {
    if (!phone && PHONE.test(line)) phone = line
    else if (!company) company = line
  }
  const truncated = message.endsWith("…") && message.length >= 301
  return { subject, name: who[1].trim() || who[2].trim(), email: who[2].trim().toLowerCase(), company, phone, message, truncated }
}
