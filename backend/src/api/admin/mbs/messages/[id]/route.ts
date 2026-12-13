import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import { messagesService } from "../../../../../lib/messages/threads"

/**
 * GET  /admin/mbs/messages/:id  the conversation, its messages (oldest
 *      first), the customer with the same email if any, and the names of
 *      the admins who replied.
 * POST /admin/mbs/messages/:id  { status?: "open" | "closed", unread?: boolean }
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const svc = messagesService(req.scope)
  const thread = (await svc.listMessageThreads({ id: req.params.id }, { take: 1 }))[0]
  if (!thread) return res.status(404).json({ message: "Conversation not found." })
  const messages = await svc.listMessages({ thread_id: thread.id }, { take: 500, order: { created_at: "ASC" } })

  let customer: { id: string; name: string; company: string | null } | null = null
  try {
    const [c] = await req.scope.resolve(Modules.CUSTOMER).listCustomers({ email: thread.email }, { take: 1 })
    if (c) customer = { id: c.id, name: [c.first_name, c.last_name].filter(Boolean).join(" ") || c.email, company: c.company_name ?? null }
  } catch { /* no link */ }

  const userIds = [...new Set(messages.map((m: any) => m.sent_by).filter(Boolean))] as string[]
  const admins: Record<string, string> = {}
  if (userIds.length) {
    try {
      const users = await req.scope.resolve(Modules.USER).listUsers({ id: userIds }, { take: userIds.length })
      for (const u of users) admins[u.id] = [u.first_name, u.last_name].filter(Boolean).join(" ") || u.email
    } catch { /* names optional */ }
  }

  const { reply_token, ...rest } = thread
  res.json({ thread: rest, messages, customer, admins })
}

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const svc = messagesService(req.scope)
  const body = (req.body ?? {}) as { status?: string; unread?: boolean }
  const patch: any = { id: req.params.id }
  if (body.status === "open" || body.status === "closed") patch.status = body.status
  if (typeof body.unread === "boolean") patch.unread = body.unread
  if (Object.keys(patch).length === 1) return res.status(400).json({ message: "Nothing to change." })
  const exists = (await svc.listMessageThreads({ id: req.params.id }, { take: 1 }))[0]
  if (!exists) return res.status(404).json({ message: "Conversation not found." })
  const { reply_token, ...thread } = await svc.updateMessageThreads(patch)
  res.json({ thread })
}
