import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ReplyError, sendReply } from "../../../../../../lib/messages/reply"

/**
 * POST /admin/mbs/messages/:id/reply  { body } or { retry: <message id> }
 * Emails the reply (Reply-To brings the answer back into this
 * conversation). A failed send is stored as failed and returned with
 * its error, so the admin sees it and can retry.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const b = (req.body ?? {}) as { body?: string; retry?: string }
  const userId = (req as any).auth_context?.actor_id ?? null
  try {
    const { message } = await sendReply(req.scope, { threadId: req.params.id, body: b.body, retryId: b.retry, userId })
    /* 200 either way: the reply is stored; reply.status says sent / failed. */
    res.json({ reply: message })
  } catch (e: any) {
    if (e instanceof ReplyError) return res.status(e.status).json({ message: e.message })
    throw e
  }
}
