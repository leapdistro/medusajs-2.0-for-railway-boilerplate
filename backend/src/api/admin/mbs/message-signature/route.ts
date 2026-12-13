import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import {
  DEFAULT_SIGNOFF, accountName, cleanPersonal, companySignature, personalFor,
} from "../../../../lib/messages/signature"

/**
 * GET  /admin/mbs/message-signature → the signed-in admin's signature for
 *      Admin → Messages replies, plus the shared company lines (read-only
 *      here: MBS Settings → Contact Info).
 * POST /admin/mbs/message-signature { signoff, name, title, phone } saves
 *      it on their own user (metadata.mbs_signature; other keys kept).
 */
async function state(req: MedusaRequest, user: any) {
  return {
    signature: personalFor(user),
    saved: !!user?.metadata?.mbs_signature,
    defaults: { signoff: DEFAULT_SIGNOFF, name: accountName(user) },
    company: await companySignature(req.scope),
  }
}

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const userId = (req as any).auth_context?.actor_id
  if (!userId) return res.status(401).json({ message: "Sign in again." })
  const user = await req.scope.resolve(Modules.USER).retrieveUser(userId)
  res.json(await state(req, user))
}

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const userId = (req as any).auth_context?.actor_id
  if (!userId) return res.status(401).json({ message: "Sign in again." })
  const users: any = req.scope.resolve(Modules.USER)
  const user = await users.retrieveUser(userId)
  const next = { ...personalFor(user), ...cleanPersonal(req.body) }
  const updated = await users.updateUsers({
    id: userId,
    metadata: { ...(user.metadata ?? {}), mbs_signature: next },
  })
  res.json(await state(req, updated))
}
