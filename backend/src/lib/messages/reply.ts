import { Modules } from "@medusajs/framework/utils"
import { messagesConfig, replyAddress } from "./config"
import { messagesService, touchThread, type MessageRow, type ThreadRow } from "./threads"
import { cleanText } from "./text"

const MAX_REPLY = 10_000

/** "Sam" (admin user's first name) → "Sam, Mind Body Spirit". */
async function signatureFor(container: any, userId: string | null): Promise<{ signature: string; name: string | null }> {
  if (!userId) return { signature: "The Mind Body Spirit team", name: null }
  try {
    const user = await container.resolve(Modules.USER).retrieveUser(userId)
    const first = String(user?.first_name ?? "").trim()
    return first ? { signature: `${first}, Mind Body Spirit`, name: first } : { signature: "The Mind Body Spirit team", name: null }
  } catch {
    return { signature: "The Mind Body Spirit team", name: null }
  }
}

export class ReplyError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

/**
 * Emails a reply typed in Admin → Messages and stores it on the thread.
 *
 * The message row is written first ("sending"), then sent through the
 * email-notifications provider (Resend), then marked sent / failed, so a
 * failure is visible in the thread and can be retried (`retryId`). Reply-To
 * is the thread's own address on the receiving domain, so the answer comes
 * back into this thread (lib/messages/inbound.ts).
 */
export async function sendReply(container: any, args: {
  threadId: string; body?: string; retryId?: string; userId: string | null
}): Promise<{ message: MessageRow }> {
  const cfg = messagesConfig()
  if (!cfg.canSend) throw new ReplyError("Email sending isn't set up on this server (RESEND_API_KEY / RESEND_FROM_EMAIL).", 503)

  const svc = messagesService(container)
  const thread: ThreadRow | undefined = (await svc.listMessageThreads({ id: args.threadId }, { take: 1 }))[0]
  if (!thread) throw new ReplyError("Conversation not found.", 404)

  let msg: MessageRow
  if (args.retryId) {
    msg = (await svc.listMessages({ id: args.retryId, thread_id: thread.id }, { take: 1 }))[0]
    if (!msg) throw new ReplyError("Message not found.", 404)
    if (msg.direction !== "out" || msg.status !== "failed") throw new ReplyError("Only a reply that failed to send can be sent again.")
    await svc.updateMessages({ id: msg.id, status: "sending", error: null })
  } else {
    const body = cleanText(String(args.body ?? ""))
    if (!body) throw new ReplyError("Write a reply first.")
    if (body.length > MAX_REPLY) throw new ReplyError(`Keep the reply under ${MAX_REPLY.toLocaleString()} characters.`)
    msg = await svc.createMessages({
      thread_id: thread.id,
      direction: "out",
      body,
      sent_by: args.userId,
      status: "sending",
    })
  }

  /* Their latest message, quoted under the reply for context. */
  const lastIn: MessageRow | undefined = (await svc.listMessages(
    { thread_id: thread.id, direction: "in" },
    { take: 1, order: { created_at: "DESC" } },
  ))[0]
  const { signature, name } = await signatureFor(container, msg.sent_by ?? args.userId)
  const subject = /^re:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`
  const quoted = lastIn ? (lastIn.body.length > 1500 ? `${lastIn.body.slice(0, 1500)}…` : lastIn.body) : null
  const text = `${msg.body}\n\n— ${signature}${quoted ? `\n\n${"-".repeat(20)}\nYou wrote:\n${quoted.split("\n").map((l) => `> ${l}`).join("\n")}` : ""}`

  let error: string | null = null
  let providerId: string | null = null
  try {
    const notification: any = container.resolve(Modules.NOTIFICATION)
    const [n] = await notification.createNotifications([{
      to: thread.email,
      channel: "email",
      template: "message-reply",
      from: cfg.from,
      data: {
        emailOptions: {
          subject,
          replyTo: `Mind Body Spirit <${replyAddress(thread.reply_token)}>`,
          text,
          tags: [{ name: "kind", value: "message_reply" }],
        },
        body: msg.body,
        signature,
        quoted,
      },
    }])
    if (n?.status === "failure") error = "The email provider refused the email."
    providerId = n?.external_id ?? null
  } catch (e: any) {
    error = String(e?.message ?? e).slice(0, 500)
  }

  const updated: MessageRow = await svc.updateMessages({
    id: msg.id,
    status: error ? "failed" : "sent",
    error,
    provider_id: providerId,
    from_name: name,
  })
  if (!error) await touchThread(container, thread, { direction: "out", body: msg.body })
  return { message: updated }
}
