import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { messagesConfig } from "../../../../lib/messages/config"
import { inboundState } from "../../../../lib/messages/inbound"
import { messagesService } from "../../../../lib/messages/threads"

/**
 * GET /admin/mbs/messages?status=open|closed|all&q=
 * Conversations for Admin → Messages, newest activity first, plus counts
 * and whether sending / receiving work on this server.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const svc = messagesService(req.scope)
  const status = String((req.query as any).status ?? "open")
  const q = String((req.query as any).q ?? "").trim().toLowerCase()

  const filter: any = {}
  if (status === "open" || status === "closed") filter.status = status
  if (q) {
    const like = `%${q.replace(/[%_]/g, "")}%`
    filter.$or = [
      { email: { $ilike: like } }, { name: { $ilike: like } }, { company: { $ilike: like } },
      { subject: { $ilike: like } }, { preview: { $ilike: like } },
    ]
  }
  const [threads, open, unread, closed] = await Promise.all([
    svc.listMessageThreads(filter, { take: 200, order: { last_message_at: "DESC" } }),
    svc.listAndCountMessageThreads({ status: "open" }, { take: 1 }).then((r: any) => r[1]),
    svc.listAndCountMessageThreads({ unread: true }, { take: 1 }).then((r: any) => r[1]),
    svc.listAndCountMessageThreads({ status: "closed" }, { take: 1 }).then((r: any) => r[1]),
  ])

  const cfg = messagesConfig()
  res.json({
    threads: threads.map(({ reply_token, ...t }: any) => t),
    counts: { open, unread, closed },
    setup: {
      canSend: cfg.canSend,
      from: cfg.from,
      replyDomain: cfg.replyDomain,
      inbound: { ...inboundState },
    },
  })
}
