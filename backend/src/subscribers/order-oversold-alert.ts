import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { sendFeedNotification } from "../lib/feed-notification"

/**
 * The last line of defence for stock (lib/pool-stock.ts keeps carts and
 * checkout inside what's on the shelf): after every order, look at the
 * stock items it drew on. If more is reserved than the shelf holds, an
 * order got through that shouldn't have (an order made in admin, a stock
 * count lowered under open orders, two backend instances). Nothing is
 * changed; the bell says which item and by how much, so the buyer can be
 * told before the box is packed.
 */
export default async function orderOversoldAlert({ event, container }: SubscriberArgs<{ id?: string }>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const orderId = event.data?.id
  if (!orderId) return
  try {
    /* The order's reservations are written by the same workflow that
     * announces it; give them a moment to land. */
    await new Promise((r) => setTimeout(r, 3000))
    const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const { rows } = await pg.raw(
      `select ii.sku, ii.title, t.stocked, t.reserved,
              (select o.display_id from "order" o where o.id = ?) as display_id
       from (
         select il.inventory_item_id, sum(il.stocked_quantity)::float as stocked, sum(il.reserved_quantity)::float as reserved
         from inventory_level il
         where il.deleted_at is null and il.inventory_item_id in (
           select pvi.inventory_item_id
           from order_item oi
           join order_line_item li on li.id = oi.item_id
           join product_variant_inventory_item pvi on pvi.variant_id = li.variant_id and pvi.deleted_at is null
           where oi.order_id = ? and oi.deleted_at is null)
         group by il.inventory_item_id) t
       join inventory_item ii on ii.id = t.inventory_item_id
       where t.reserved > t.stocked`,
      [orderId, orderId],
    )
    const over = rows as { sku: string | null; title: string | null; stocked: number; reserved: number; display_id: number | null }[]
    if (!over.length) return
    const list = over
      .map((o) => `${o.title || o.sku || "item"}${o.sku && o.title ? ` (${o.sku})` : ""}: ${o.reserved} reserved, ${o.stocked} on the shelf`)
      .join("; ")
    logger.warn(`[oversold] order #${over[0].display_id ?? orderId}: ${list}`)
    await sendFeedNotification(container, {
      title: `Oversold on order #${over[0].display_id ?? ""}`.trim(),
      description: `Open orders need more than the shelf holds. ${list}. Check the count, or contact the buyer before packing.`,
    })
  } catch (e: any) {
    logger.warn(`[oversold] order ${orderId} not checked: ${e?.message}`)
  }
}

export const config: SubscriberConfig = {
  event: "order.placed",
}
