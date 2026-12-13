import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import { TierSwitchError, applyTierSwitch, planTierSwitch, tierOptions } from "../../../../lib/tier-switch"

/**
 * Change a received product's tier (lib/tier-switch.ts).
 *
 * GET  ?productId=            → its tier and the tiers it can move to
 * POST { productId, to }      → preview: everything that would change (nothing written)
 * POST { productId, to, from, confirm: true } → switch. `from` must still
 *      be its tier, so a double-click or a second tab can't switch twice.
 */
const running = new Set<string>()

export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const productId = String((req.query as any)?.productId ?? "")
  if (!productId) return res.status(400).json({ message: "productId is required." })
  res.json(await tierOptions(req.scope, productId))
}

export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const b = (req.body ?? {}) as { productId?: string; to?: string; from?: string; confirm?: boolean }
  if (!b.productId || !b.to) return res.status(400).json({ message: "productId and to are required." })
  if (running.has(b.productId)) return res.status(409).json({ message: "A tier switch for this product is already running." })
  running.add(b.productId)
  try {
    const plan = await planTierSwitch(req.scope, b.productId, b.to)
    if (!b.confirm) return res.json({ plan })
    if (b.from && b.from !== plan.from.key) {
      return res.status(409).json({ message: `It's in ${plan.from.label} now, not the tier you saw. Reload and try again.` })
    }
    const userId = (req as any).auth_context?.actor_id ?? null
    let name: string | null = null
    if (userId) {
      try {
        const u = await req.scope.resolve(Modules.USER).retrieveUser(userId)
        name = [u?.first_name, u?.last_name].filter(Boolean).join(" ") || u?.email || null
      } catch { /* id only */ }
    }
    const result = await applyTierSwitch(req.scope, plan, { userId, name })
    res.json({ ok: true, plan, ...result })
  } catch (e: any) {
    if (e instanceof TierSwitchError) return res.status(e.status).json({ message: e.message })
    throw e
  } finally {
    running.delete(b.productId)
  }
}
