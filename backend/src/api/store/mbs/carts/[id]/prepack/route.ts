import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { addToCartWorkflow, deleteLineItemsWorkflow, updateLineItemInCartWorkflow } from "@medusajs/medusa/core-flows"
import {
  buildMeta, buyerUnitPrice, checkSplit, loadPrepackConfig, prepackCustomer, pricingModeOf, prepackVariant, readPrepackMeta,
} from "../../../../../../lib/prepack"
import { cartStock, NEW_LINE, shortLineMessage } from "../../../../../../lib/pool-stock"

/**
 * POST /store/mbs/carts/:id/prepack — the only way a pre-packed line gets
 * into a cart (lib/prepack.ts; Medusa's own line-item routes refuse
 * metadata.prepack, see middlewares.ts).
 *
 * Body:
 *   { variant_id, quantity, packs: { <size id>: count } }            add a pre-packed line
 *   { line_id, quantity?, packs }                                     change a line's split (or pre-pack a bulk line)
 *   { line_id, bulk: true }                                           back to bulk (same variant and quantity)
 *
 * The split is checked here, the fee comes from MBS Settings, and the line
 * is priced at the buyer's own price + the fee per unit (a custom price,
 * which Medusa keeps; /store/mbs/carts/:id/refresh re-prices it).
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const logger = req.scope.resolve(ContainerRegistrationKeys.LOGGER)
  const cartId = req.params.id
  const customerId = (req as unknown as { auth_context?: { actor_id?: string } }).auth_context?.actor_id
  const body = (req.body ?? {}) as { variant_id?: unknown; line_id?: unknown; quantity?: unknown; packs?: unknown; bulk?: unknown }

  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: carts } = await query.graph({
    entity: "cart",
    fields: ["id", "customer_id", "completed_at", "items.id", "items.variant_id", "items.quantity", "items.metadata"],
    filters: { id: cartId },
  })
  const cart = (carts as any[])[0]
  if (!cart || !customerId || cart.customer_id !== customerId) {
    return res.status(404).json({ ok: false, message: "Cart not found" })
  }
  if (cart.completed_at) return res.status(409).json({ ok: false, message: "This cart was already ordered" })

  const lineId = typeof body.line_id === "string" ? body.line_id : null
  const line = lineId ? (cart.items ?? []).find((i: any) => i.id === lineId) : null
  if (lineId && !line) return res.status(404).json({ ok: false, message: "That line isn't in your cart" })

  /* Back to bulk: a custom-priced line can't drop its price in place, so
   * swap it for a plain line of the same size and quantity. */
  if (line && body.bulk === true) {
    if (!readPrepackMeta(line.metadata)) return res.json({ ok: true })
    const rest = { ...(line.metadata ?? {}) } as Record<string, unknown>
    delete rest.prepack
    try {
      await deleteLineItemsWorkflow(req.scope).run({ input: { cart_id: cart.id, ids: [line.id] } })
      await addToCartWorkflow(req.scope).run({
        input: { cart_id: cart.id, items: [{ variant_id: line.variant_id, quantity: line.quantity, ...(Object.keys(rest).length ? { metadata: rest } : {}) }] },
      })
      return res.json({ ok: true })
    } catch (e: any) {
      logger.warn(`[prepack] back to bulk ${cart.id}/${line.id}: ${e?.message}`)
      return res.status(400).json({ ok: false, message: e?.message ?? "Could not change the line" })
    }
  }

  const who = await prepackCustomer(req.scope, customerId)
  if ("message" in who) return res.status(who.status).json({ ok: false, message: who.message })

  const variantId = line ? line.variant_id : typeof body.variant_id === "string" ? body.variant_id : ""
  if (!variantId) return res.status(400).json({ ok: false, message: "Missing variant_id" })
  const quantity = body.quantity == null && line ? Number(line.quantity) : Number(body.quantity)
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
    return res.status(400).json({ ok: false, message: "Invalid quantity" })
  }

  const config = await loadPrepackConfig(req.scope, pricingModeOf(who.customer.metadata))
  const variant = await prepackVariant(req.scope, variantId, config)
  if (!variant) return res.status(404).json({ ok: false, message: "Product not found" })
  if (variant.refused) return res.status(400).json({ ok: false, message: variant.refused })

  const split = checkSplit(config, variant.net_grams, body.packs)
  if ("message" in split) return res.status(400).json({ ok: false, message: split.message })

  const base = await buyerUnitPrice(req.scope, variantId, who.customer.groupIds)
  if (base == null) return res.status(400).json({ ok: false, message: "No price for this size" })

  /* Shared stock (lib/pool-stock.ts): this route runs the cart workflows
   * itself, so the check on Medusa's line-item routes doesn't see it. A
   * new line, or a line whose quantity goes up, must fit with the rest of
   * the cart. */
  if (!line || quantity > Number(line.quantity)) {
    try {
      const stock = await cartStock(req.scope, cart.id, line ? { kind: "set", lineId: line.id, quantity } : { kind: "add", variantId, quantity })
      const checked = stock.lines.find((l) => l.id === (line ? line.id : NEW_LINE))
      if (checked?.short) return res.status(409).json({ ok: false, message: shortLineMessage(checked) })
    } catch (e: any) {
      logger.warn(`[prepack] ${cart.id} stock not checked: ${e?.message}`)
    }
  }

  const prepack = buildMeta(split, base, variant.pool_units, variant.net_grams)
  const unitPrice = Math.round((base + split.fee) * 100) / 100

  try {
    if (line) {
      await updateLineItemInCartWorkflow(req.scope).run({
        input: {
          cart_id: cart.id,
          item_id: line.id,
          update: { quantity, unit_price: unitPrice, metadata: { ...(line.metadata ?? {}), prepack } },
        },
      })
    } else {
      await addToCartWorkflow(req.scope).run({
        input: { cart_id: cart.id, items: [{ variant_id: variantId, quantity, unit_price: unitPrice, metadata: { prepack } }] },
      })
    }
  } catch (e: any) {
    logger.warn(`[prepack] ${cart.id}: ${e?.message}`)
    const msg = String(e?.message ?? "")
    return res.status(400).json({
      ok: false,
      message: /inventory|stock/i.test(msg) ? "Not enough stock available." : msg || "Could not add to cart",
    })
  }

  /* "Same as last time" on the next product page. Medusa merges customer
   * metadata, so the other keys stay. */
  try {
    const customerService: any = req.scope.resolve(Modules.CUSTOMER)
    await customerService.updateCustomers(who.customer.id, {
      metadata: {
        ...who.customer.metadata,
        prepack_last: { packs: Object.fromEntries(split.packs.map((p) => [p.id, p.count])), pool_units: variant.pool_units },
      },
    })
  } catch { /* remembering the split is a convenience */ }

  return res.json({ ok: true, unit_price: unitPrice, prepack })
}
