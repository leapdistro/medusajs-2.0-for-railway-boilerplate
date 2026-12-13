import { Modules } from "@medusajs/framework/utils"
import { sendFeedNotification } from "../feed-notification"
import { messagesConfig } from "./config"
import { messagesService, touchThread, type ThreadRow } from "./threads"
import { cleanText, htmlToText, parseAddress, stripQuoted } from "./text"

/**
 * Picks up answers to our replies. Resend stores every email sent to the
 * receiving domain (reply.hempmbs.com); once a minute (jobs/messages-inbound)
 * we list the newest ones, skip those already stored (provider_id), match
 * each to a thread by the secret token in its To address
 * (t-<token>@reply.hempmbs.com), fetch the body and store it.
 *
 * Received email is untrusted input: it is stored and shown as plain text,
 * never acted on. Email to the domain without a known token is ignored.
 * Polling instead of a webhook: nothing to expose or sign, and Resend keeps
 * the email if the server is down, so the next pass catches up.
 */

const API = "https://api.resend.com"
const PAGE = 50

type Listed = { id: string; from?: string; to?: string[] | string; cc?: string[] | null; subject?: string; created_at?: string }

export const inboundState: { lastRunAt: string | null; lastError: string | null; lastOkAt: string | null } = {
  lastRunAt: null, lastError: null, lastOkAt: null,
}
const ignored = new Set<string>()

async function resendGet<T>(path: string, key: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${key}` } })
  const json: any = await res.json().catch(() => ({}))
  if (!res.ok) {
    const name = json?.name ? `${json.name}: ` : ""
    throw new Error(`Resend ${res.status} ${name}${json?.message ?? "request failed"}`)
  }
  return json as T
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v ? [String(v)] : [])

export async function pollInbound(container: any, log: { info: (m: string) => void; warn: (m: string) => void }): Promise<number> {
  const cfg = messagesConfig()
  inboundState.lastRunAt = new Date().toISOString()
  if (!cfg.apiKey) { inboundState.lastError = "No Resend API key."; return 0 }

  let listed: Listed[]
  try {
    const r = await resendGet<{ data?: Listed[] }>(`/emails/receiving?limit=${PAGE}`, cfg.apiKey)
    listed = r.data ?? []
  } catch (e: any) {
    inboundState.lastError = e?.message ?? String(e)
    throw e
  }

  const svc = messagesService(container)
  const ids = listed.map((e) => e.id).filter((id) => id && !ignored.has(id))
  if (!ids.length) { inboundState.lastError = null; inboundState.lastOkAt = inboundState.lastRunAt; return 0 }
  const known = new Set<string>((await svc.listMessages({ provider_id: ids }, { take: ids.length, select: ["provider_id"] })).map((m: any) => m.provider_id))

  const tokenRe = new RegExp(`\\bt-([a-z0-9]{20})@${cfg.replyDomain.replace(/\./g, "\\.")}`, "i")
  let stored = 0
  /* Oldest first, so a thread's messages are stored in order. */
  for (const e of [...listed].reverse()) {
    if (!e.id || known.has(e.id) || ignored.has(e.id)) continue
    const addrs = [...asList(e.to), ...asList(e.cc)].join(" ")
    const token = tokenRe.exec(addrs)?.[1]?.toLowerCase()
    const thread: ThreadRow | undefined = token
      ? (await svc.listMessageThreads({ reply_token: token }, { take: 1 }))[0]
      : undefined
    if (!thread) {
      ignored.add(e.id)
      log.info(`[messages] ignored received email ${e.id}: no conversation for its address`)
      continue
    }

    const full = await resendGet<any>(`/emails/receiving/${e.id}`, cfg.apiKey)
    const raw = cleanText(full?.text ? String(full.text) : full?.html ? htmlToText(String(full.html)) : "")
    const body = stripQuoted(raw) || "(empty message)"
    const from = parseAddress(full?.from ?? e.from)
    const atts = Array.isArray(full?.attachments)
      ? full.attachments.map((a: any) => ({ filename: String(a?.filename ?? "file"), content_type: a?.content_type ?? undefined, size: a?.size ?? undefined }))
      : []
    const at = full?.created_at ? new Date(full.created_at).toISOString() : new Date().toISOString()

    try {
      await svc.createMessages({
        thread_id: thread.id,
        direction: "in",
        body,
        body_full: raw !== body ? raw : null,
        from_email: from.email || null,
        from_name: from.name,
        status: "received",
        provider_id: e.id,
        attachments: atts.length ? atts : null,
      })
    } catch (err: any) {
      /* Unique provider_id: another pass stored it first. */
      if (/unique|duplicate/i.test(String(err?.message))) continue
      throw err
    }
    await touchThread(container, thread, { direction: "in", body, at })
    stored++

    const who = from.name ?? thread.name
    await sendFeedNotification(container, {
      title: `New reply: ${thread.subject}`,
      description: `${who} <${from.email || thread.email}>\n\n${body.slice(0, 300)}${body.length > 300 ? "…" : ""}\n\nAdmin → Messages`,
    })
    try {
      const notification: any = container.resolve(Modules.NOTIFICATION)
      await notification.createNotifications([{
        to: cfg.teamEmail,
        channel: "email",
        template: "contact-team",
        from: process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM,
        data: {
          emailOptions: { subject: `Reply: ${thread.subject} — ${who}` },
          kind: "reply",
          subject: thread.subject,
          name: who,
          email: from.email || thread.email,
          phone: thread.phone,
          company: thread.company,
          message: body,
          adminUrl: cfg.adminUrl(thread.id),
        },
      }])
    } catch (err: any) {
      log.warn(`[messages] team alert for ${thread.id} failed: ${err?.message}`)
    }
  }
  inboundState.lastError = null
  inboundState.lastOkAt = inboundState.lastRunAt
  return stored
}
