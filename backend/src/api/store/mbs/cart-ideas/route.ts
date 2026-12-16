import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { cartIdeas } from "../../../../lib/cart-ideas"

/**
 * GET /store/mbs/cart-ideas?cart_id= — "Ideas for your store" for the
 * signed-in buyer's cart (lib/cart-ideas). Approved buyers only; anyone
 * else gets no ideas. Never fails the cart page: errors answer with no
 * ideas.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const customerId = (req as unknown as { auth_context?: { actor_id?: string } }).auth_context?.actor_id
  if (!customerId) return res.status(401).json({ ok: false, message: "Sign in required" })
  const cartId = typeof req.query.cart_id === "string" && /^cart_[A-Za-z0-9]{6,64}$/.test(req.query.cart_id) ? req.query.cart_id : null
  try {
    const ideas = await cartIdeas(req.scope, customerId, cartId)
    res.setHeader("Cache-Control", "no-store")
    return res.json({ ok: true, ideas })
  } catch (e: any) {
    console.warn(`[cart-ideas] ${customerId}: ${e?.message ?? e}`)
    return res.json({ ok: true, ideas: null })
  }
}
