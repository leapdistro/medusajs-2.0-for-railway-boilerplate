import { randomBytes } from "crypto"
import { MBS_MESSAGES_MODULE } from "../../modules/mbs-messages"
import { previewOf } from "./text"

export type ThreadRow = {
  id: string
  source: string
  email: string
  name: string
  company: string | null
  phone: string | null
  subject: string
  status: "open" | "closed"
  unread: boolean
  reply_token: string
  last_message_at: string
  last_direction: "in" | "out"
  preview: string
  message_count: number
  created_at: string | Date
}

export type MessageRow = {
  id: string
  thread_id: string
  direction: "in" | "out"
  body: string
  body_full: string | null
  from_email: string | null
  from_name: string | null
  sent_by: string | null
  status: "received" | "sending" | "sent" | "failed"
  error: string | null
  provider_id: string | null
  attachments: Array<{ filename: string; content_type?: string; size?: number }> | null
  created_at: string | Date
}

export const messagesService = (container: any): any => container.resolve(MBS_MESSAGES_MODULE)

/** 20 lower-case hex-ish chars: safe in an email local part, unguessable. */
export const newReplyToken = () => randomBytes(15).toString("base64url").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20).padEnd(20, "0")

/** A new conversation from the contact form, with its first message. */
export async function createContactThread(container: any, c: {
  name: string; email: string; phone: string | null; company: string | null; subject: string; message: string
  source?: "contact" | "import"; at?: string
}): Promise<ThreadRow> {
  const svc = messagesService(container)
  const at = c.at ?? new Date().toISOString()
  const thread: ThreadRow = await svc.createMessageThreads({
    source: c.source ?? "contact",
    email: c.email.toLowerCase(),
    name: c.name,
    company: c.company,
    phone: c.phone,
    subject: c.subject,
    status: "open",
    unread: true,
    reply_token: newReplyToken(),
    last_message_at: at,
    last_direction: "in",
    preview: previewOf(c.message),
    message_count: 1,
    ...(c.at ? { created_at: new Date(c.at) } : {}),
  })
  await svc.createMessages({
    thread_id: thread.id,
    direction: "in",
    body: c.message,
    from_email: c.email.toLowerCase(),
    from_name: c.name,
    status: "received",
    ...(c.at ? { created_at: new Date(c.at) } : {}),
  })
  return thread
}

/** Moves the thread's summary on after a message is stored or sent. */
export async function touchThread(container: any, thread: ThreadRow, m: { direction: "in" | "out"; body: string; at?: string }) {
  await messagesService(container).updateMessageThreads({
    id: thread.id,
    last_message_at: m.at ?? new Date().toISOString(),
    last_direction: m.direction,
    preview: previewOf(m.body),
    message_count: (thread.message_count ?? 0) + 1,
    /* An answer reopens a closed conversation and marks it unread. */
    ...(m.direction === "in" ? { unread: true, status: "open" } : { unread: false }),
  })
}
