import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { cartStock, NEW_LINE, shortLineMessage } from "../../../../lib/pool-stock"

/**
 * POST /store/mbs/check-pool-availability
 * Body { cartId?, variantId, quantity } → { ok: true } | { ok: false, error }
 *
 * Would adding this to the cart take more than the shared stock holds?
 * The check itself is lib/pool-stock.ts, and it now also runs on Medusa's
 * own line-item routes (api/middlewares.ts), so nothing depends on a
 * caller asking first. Kept for storefront builds that still ask.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const body = (req.body ?? {}) as { cartId?: string; variantId?: string; quantity?: number }
  const variantId = String(body.variantId ?? "")
  const quantity = Number(body.quantity)
  if (!variantId) { res.status(400).json({ ok: false, error: "variantId is required" }); return }
  if (!Number.isFinite(quantity) || quantity < 1) {
    res.status(400).json({ ok: false, error: "quantity must be a positive integer" }); return
  }
  const stock = await cartStock(req.scope, String(body.cartId ?? ""), { kind: "add", variantId, quantity })
  const line = stock.lines.find((l) => l.id === NEW_LINE)
  if (!line?.short) { res.json({ ok: true }); return }
  res.json({ ok: false, error: shortLineMessage(line), details: { maxAdditionalOfThisVariant: line.max } })
}
