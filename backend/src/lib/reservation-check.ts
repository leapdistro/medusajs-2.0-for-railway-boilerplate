import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { sendFeedNotification } from "./feed-notification"

/**
 * Keeps stock reservations honest (owner, 2026-12-04: "items under
 * reservations when all orders have already been fulfilled").
 *
 * A reservation holds stock for an order line until it's fulfilled; the site
 * sells shelf − reserved. Two Medusa bugs (2.13.6) left reservations behind
 * and reserved counts that no longer matched them (see
 * workflows/confirm-price-edit.ts): fulfilled flower showed sold out, and
 * sold-out flower was offered as 1 QP. Edit Line Prices no longer touches
 * stock, but Medusa's own Edit Order still re-reserves fulfilled lines, so:
 *
 *  1. Leftovers: a live reservation on an order line holds at most what's
 *     still to ship, (quantity − fulfilled) × units per item, at the order's
 *     current version; nothing for a cancelled or deleted order. Anything
 *     above that is cleared or trimmed through the inventory module, so the
 *     reserved count moves with it. Reservations not tied to an order line
 *     (made by hand in admin) are left alone. A line with less reserved than
 *     it needs is reported, never filled in.
 *  2. Counts: a stock level's reserved count must equal the total of its live
 *     reservations. A mismatch is read twice, a few seconds apart, and only a
 *     level that shows the same figures both times is corrected (in one
 *     guarded statement), so an order being placed at that moment isn't
 *     mistaken for drift.
 *
 * Runs hourly (jobs/reservation-check.ts) and, for step 1 only, right after
 * any order edit (subscribers/order-edit-reservations.ts). Posts a bell
 * notice when it changes anything.
 */

type Log = { info: (m: string) => void; warn: (m: string) => void }

export type ReservationCheckResult = {
  cleared: { order: number | null; sku: string; quantity: number }[]
  trimmed: { order: number | null; sku: string; from: number; to: number }[]
  short: { order: number | null; sku: string; reserved: number; needed: number }[]
  levels: { sku: string; from: number; to: number }[]
}

const LIVE_SUM = `(select coalesce(sum(r.quantity), 0) from reservation_item r
  where r.inventory_item_id = il.inventory_item_id and r.location_id = il.location_id and r.deleted_at is null)`

export async function checkReservations(
  container: any,
  opts: {
    /** Only this order's reservations (step 1); its levels aren't recounted. */
    orderId?: string
    /** Skip step 2. */
    levels?: boolean
    recheckMs?: number
    notify?: boolean
    log?: Log
  } = {},
): Promise<ReservationCheckResult> {
  const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const inventory: any = container.resolve(Modules.INVENTORY)
  const result: ReservationCheckResult = { cleared: [], trimmed: [], short: [], levels: [] }

  /* ── 1. Reservations above what each order line still has to ship. */
  const { rows } = await pg.raw(
    `select r.id, r.quantity::float as quantity, r.inventory_item_id, r.line_item_id, ii.sku, o.display_id,
       oi.quantity::float as ordered, oi.fulfilled_quantity::float as fulfilled,
       (o.canceled_at is not null or o.deleted_at is not null) as closed,
       coalesce((select pvi.required_quantity from order_line_item li
                 join product_variant_inventory_item pvi on pvi.variant_id = li.variant_id
                  and pvi.inventory_item_id = r.inventory_item_id and pvi.deleted_at is null
                 where li.id = r.line_item_id limit 1), 1)::float as per_item
     from reservation_item r
     join inventory_item ii on ii.id = r.inventory_item_id
     join order_item oi on oi.item_id = r.line_item_id and oi.deleted_at is null
     join "order" o on o.id = oi.order_id and oi.version = o.version
     where r.deleted_at is null
       ${opts.orderId
         ? "and o.id = ?"
         /* Store-wide: leave orders changed in the last 2 minutes, so a
          * fulfillment that is clearing its own reservations right now
          * isn't cleared twice (the count would drop twice). */
         : "and not exists (select 1 from order_change oc where oc.order_id = o.id and oc.created_at > now() - interval '2 minutes')"}
     order by r.created_at`,
    opts.orderId ? [opts.orderId] : [],
  )
  const byLine = new Map<string, any[]>()
  for (const r of rows as any[]) {
    const key = `${r.line_item_id}|${r.inventory_item_id}`
    byLine.set(key, [...(byLine.get(key) ?? []), r])
  }
  for (const group of byLine.values()) {
    const first = group[0]
    const needed = first.closed ? 0 : Math.max(0, first.ordered - first.fulfilled) * first.per_item
    const held = group.reduce((s, r) => s + r.quantity, 0)
    if (held < needed) {
      result.short.push({ order: first.display_id ?? null, sku: first.sku, reserved: held, needed })
      continue
    }
    if (held === needed) continue
    /* Keep the oldest reservations up to what's needed; trim the one that
     * crosses it; clear the rest. */
    let left = needed
    const toClear: any[] = []
    for (const r of group) {
      if (left <= 0) { toClear.push(r); continue }
      if (r.quantity > left) {
        await inventory.updateReservationItems([{ id: r.id, quantity: left }])
        result.trimmed.push({ order: r.display_id ?? null, sku: r.sku, from: r.quantity, to: left })
        left = 0
      } else {
        left -= r.quantity
      }
    }
    if (toClear.length) {
      await inventory.softDeleteReservationItems(toClear.map((r) => r.id))
      for (const r of toClear) result.cleared.push({ order: r.display_id ?? null, sku: r.sku, quantity: r.quantity })
    }
  }

  /* ── 2. Reserved counts that don't match their reservations. */
  if (opts.levels !== false && !opts.orderId) {
    const read = async () => {
      const { rows } = await pg.raw(
        `select il.id, ii.sku, il.reserved_quantity::float as reserved, ${LIVE_SUM}::float as live
         from inventory_level il join inventory_item ii on ii.id = il.inventory_item_id
         where il.deleted_at is null and il.reserved_quantity <> ${LIVE_SUM}`,
      )
      return rows as { id: string; sku: string; reserved: number; live: number }[]
    }
    const first = await read()
    if (first.length) {
      await new Promise((r) => setTimeout(r, opts.recheckMs ?? 5000))
      const again = new Map((await read()).map((l) => [l.id, l]))
      for (const l of first) {
        const b = again.get(l.id)
        if (!b || b.reserved !== l.reserved || b.live !== l.live) continue
        const { rowCount } = await pg.raw(
          `update inventory_level il
             set reserved_quantity = ?, raw_reserved_quantity = jsonb_build_object('value', ?::text, 'precision', 20), updated_at = now()
           where il.id = ? and il.reserved_quantity = ? and ${LIVE_SUM} = ?`,
          [l.live, String(l.live), l.id, l.reserved, l.live],
        )
        if (rowCount) result.levels.push({ sku: l.sku, from: l.reserved, to: l.live })
      }
    }
  }

  const changed = result.cleared.length + result.trimmed.length + result.levels.length
  const log = opts.log
  if (changed) log?.info(`[reservation-check] ${describe(result)}`)
  if (result.short.length) {
    log?.warn(`[reservation-check] lines holding less than they need: ${result.short.map((s) => `#${s.order} ${s.sku} ${s.reserved}/${s.needed}`).join(", ")}`)
  }
  if (changed && opts.notify !== false) {
    await sendFeedNotification(container, { title: "Stock reservations corrected", description: describe(result) })
  }
  return result
}

function describe(r: ReservationCheckResult): string {
  const parts: string[] = []
  if (r.cleared.length) parts.push(`Cleared ${r.cleared.length} reservation${r.cleared.length === 1 ? "" : "s"} on shipped lines: ${r.cleared.map((c) => `#${c.order} ${c.sku}`).join(", ")}.`)
  if (r.trimmed.length) parts.push(`Trimmed ${r.trimmed.length} to what's left to ship: ${r.trimmed.map((t) => `#${t.order} ${t.sku} ${t.from}→${t.to}`).join(", ")}.`)
  if (r.levels.length) parts.push(`Corrected the reserved count on ${r.levels.length} item${r.levels.length === 1 ? "" : "s"}: ${r.levels.map((l) => `${l.sku} ${l.from}→${l.to}`).join(", ")}.`)
  return parts.join(" ")
}
