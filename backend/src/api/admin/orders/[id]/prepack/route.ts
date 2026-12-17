import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { readPrepackMeta } from "../../../../../lib/prepack"

/**
 * The warehouse's pre-pack job for one order (lib/prepack.ts), read by the
 * order page's "Pre-pack" panel.
 *
 * GET  → { lines: [{ id, product_id, title, size, units, packs, leftover_grams, … }], packed }
 *        One entry per pre-packed order line; pack counts are for the whole
 *        line (split × quantity). Lines edited down to 0 are left out.
 * POST { line_id, key, packed } → ticks a size (key = size id) or the bag
 *        (key = "bag") as packed, on order.metadata.prepack_packed.
 */
type Packed = Record<string, Record<string, boolean>>

async function loadOrder(req: MedusaRequest) {
  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order",
    fields: [
      "id", "display_id", "metadata",
      "items.id", "items.quantity", "items.detail.quantity", "items.metadata",
      "items.product_id", "items.product_title", "items.product_handle", "items.variant_title",
    ],
    filters: { id: req.params.id },
  })
  return (data as any[])[0] ?? null
}

export async function GET(req: MedusaRequest, res: MedusaResponse) {
  const order = await loadOrder(req)
  if (!order) return res.status(404).json({ message: "Order not found" })
  const lines = ((order.items ?? []) as any[])
    .map((i) => ({ i, meta: readPrepackMeta(i.metadata), qty: Number(i.detail?.quantity ?? i.quantity) || 0 }))
    .filter((x) => x.meta && x.qty > 0)
    .map(({ i, meta, qty }) => ({
      id: i.id,
      product_id: i.product_id,
      handle: i.product_handle ?? null,
      title: i.product_title ?? "",
      size: i.variant_title ?? "",
      units: qty,
      packs: meta!.packs.map((p) => ({ id: p.id, label: p.label, grams: p.grams, count: p.count * qty })),
      /* One bag per unit: each QP's leftover is weighed and bagged on its own. */
      bags: meta!.leftover_grams > 0 ? qty : 0,
      leftover_grams: meta!.leftover_grams,
      grams: Math.round(meta!.usable_grams * qty * 10) / 10,
      fee_total: Math.round(meta!.fee_per_unit * qty * 100) / 100,
    }))
  const packed = (order.metadata?.prepack_packed ?? {}) as Packed
  return res.json({ display_id: order.display_id, lines, packed })
}

export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const body = (req.body ?? {}) as { line_id?: unknown; key?: unknown; packed?: unknown }
  if (typeof body.line_id !== "string" || typeof body.key !== "string" || typeof body.packed !== "boolean") {
    return res.status(400).json({ message: "line_id, key and packed are required" })
  }
  const order = await loadOrder(req)
  if (!order) return res.status(404).json({ message: "Order not found" })
  const item = ((order.items ?? []) as any[]).find((i) => i.id === body.line_id)
  const meta = item ? readPrepackMeta(item.metadata) : null
  if (!meta) return res.status(400).json({ message: "That line isn't pre-packed" })
  if (body.key !== "bag" && !meta.packs.some((p) => p.id === body.key)) {
    return res.status(400).json({ message: "Unknown pack size" })
  }
  const packed: Packed = { ...((order.metadata?.prepack_packed ?? {}) as Packed) }
  packed[body.line_id] = { ...(packed[body.line_id] ?? {}), [body.key]: body.packed }
  const orderService: any = req.scope.resolve(Modules.ORDER)
  /* Spread the rest: QBO, shipping and the customer note live here too. */
  await orderService.updateOrders(order.id, { metadata: { ...(order.metadata ?? {}), prepack_packed: packed } })
  return res.json({ ok: true, packed })
}
