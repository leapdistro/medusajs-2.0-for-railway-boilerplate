import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { cartStock } from "../../../../../../lib/pool-stock"

/**
 * GET /store/mbs/carts/:id/stock — does this cart still fit the stock?
 * (lib/pool-stock.ts). Carts don't hold stock, so another buyer's order
 * or a stock correction can leave a line bigger than what's left. The
 * cart and checkout pages read this to cap the quantity stepper and to
 * mark the lines to lower before the order can be placed.
 *
 *   { ok, lines: [{ id, max, short, shared }] }
 * `max` = the most the line can hold with the other lines as they are
 * (null = not stock-tracked); `shared` = other lines draw on the same stock.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const stock = await cartStock(req.scope, req.params.id)
  res.setHeader("Cache-Control", "no-store")
  res.json({
    ok: stock.ok,
    lines: stock.lines.map((l) => ({ id: l.id, max: l.max, short: l.short, shared: l.shared })),
  })
}
