import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { loadPrepackConfig, prepackCustomer, pricingModeOf, prepackVariants } from "../../../../lib/prepack"

/**
 * GET /store/mbs/prepack[?variant_id=] — what the product page needs to
 * offer pre-packing (lib/prepack.ts): the pack sizes with their fees,
 * the buyer's last split ("Same as last
 * time"), and for a variant whether it can be pre-packed and its pool
 * units (?variant_ids=a,b,… for up to 200: the cart, catalog grid and bulk
 * view). Buyers without the switch get { enabled: false } (never an error
 * page: the product page just shows no choice).
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  res.setHeader("Cache-Control", "no-store")
  const customerId = (req as unknown as { auth_context?: { actor_id?: string } }).auth_context?.actor_id
  const who = await prepackCustomer(req.scope, customerId)
  if ("message" in who) return res.json({ ok: true, enabled: false })

  const config = await loadPrepackConfig(req.scope, pricingModeOf(who.customer.metadata))
  /* One variant (product page) or several (cart: variant_ids=a,b). */
  type Info = { id: string; pool_units: number; net_grams: number; eligible: boolean; reason: string | null }
  const ok = (id: unknown): id is string => typeof id === "string" && /^variant_[A-Za-z0-9]{6,64}$/.test(id)
  const one = ok(req.query.variant_id) ? req.query.variant_id : null
  const many = typeof req.query.variant_ids === "string"
    ? [...new Set(req.query.variant_ids.split(",").map((s) => s.trim()).filter(ok))].slice(0, 200)
    : []
  const infos = new Map<string, Info>()
  /* One query for all of them (catalog grid / bulk view ask for a page at a time). */
  const found = await prepackVariants(req.scope, [...new Set([...(one ? [one] : []), ...many])], config).catch(() => new Map())
  for (const v of found.values()) {
    infos.set(v.id, { id: v.id, pool_units: v.pool_units, net_grams: v.net_grams, eligible: !v.refused, reason: v.refused })
  }
  const variant = one ? infos.get(one) ?? null : null
  const last = who.customer.metadata.prepack_last
  return res.json({
    ok: true,
    enabled: config.sizes.length > 0,
    sizes: config.sizes,
    last: last && typeof last === "object" && last.packs && typeof last.packs === "object"
      ? { packs: last.packs, pool_units: Number(last.pool_units) || 1 }
      : null,
    variant,
    ...(many.length ? { variants: Object.fromEntries(many.map((id) => [id, infos.get(id) ?? null])) } : {}),
  })
}
