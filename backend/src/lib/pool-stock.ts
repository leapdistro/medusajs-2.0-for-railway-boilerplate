import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

/**
 * Shared-stock check for carts (owner, 2026-12-17: "cart can't let it add
 * more than what's in stock").
 *
 * Sizes of one product draw on one stock item (QP = 1, ½ LB = 2, LB = 4 QPs;
 * a case = N boxes). Medusa checks each cart line on its own, so 4 QP + 1 LB
 * passed against a shelf of 6 QPs, at add, at a quantity change and when the
 * order was placed (its reservation step also checks line by line), and the
 * order oversold. This sums what the whole cart needs per stock item and
 * compares it with what can be sold: on the shelf minus what placed orders
 * have reserved.
 *
 * Carts never hold stock: two buyers can both have the last QP in their
 * carts, and the first to place the order gets it. So the same check runs
 *   - before a line is added or its quantity raised (api/middlewares.ts and
 *     the pre-pack route),
 *   - on the cart page, to mark lines that no longer fit (GET
 *     /store/mbs/carts/:id/stock),
 *   - when the order is placed, one checkout at a time per stock item
 *     (guardCheckoutStock in api/middlewares.ts).
 */

export type CartChange =
  | { kind: "add"; variantId: string; quantity: number }
  | { kind: "set"; lineId: string; quantity: number }

/** What one unit of a variant takes from each stock item. */
export type Need = { item: string; per: number }

export type StockLine = {
  id: string
  variant_id: string
  /** Size name ("QP") and product name, for messages. */
  size: string
  product: string
  quantity: number
  /** The most this line can hold with the other lines as they are; null = not stock-tracked. */
  max: number | null
  short: boolean
  /** Other lines in the cart draw on the same stock. */
  shared: boolean
}

export type CartStock = {
  ok: boolean
  lines: StockLine[]
  pools: { item: string; available: number; needed: number }[]
}

/** The line a "add" change stands for in `lines`. */
export const NEW_LINE = "new"

type RawLine = { id: string; variant_id: string; size: string; product: string; quantity: number }

/** The arithmetic, apart from the database reads. */
export function poolStock(
  lines: RawLine[],
  /** variant id → its stock needs; a variant that isn't stock-tracked is absent. */
  needs: Map<string, Need[]>,
  /** stock item id → sellable units (shelf − reserved). */
  available: Map<string, number>,
): CartStock {
  const needed = new Map<string, number>()
  const users = new Map<string, number>()
  for (const l of lines) {
    for (const n of needs.get(l.variant_id) ?? []) {
      needed.set(n.item, (needed.get(n.item) ?? 0) + l.quantity * n.per)
      users.set(n.item, (users.get(n.item) ?? 0) + 1)
    }
  }
  const out: StockLine[] = lines.map((l) => {
    const mine = needs.get(l.variant_id)
    if (!mine?.length) return { ...l, max: null, short: false, shared: false }
    let max = Infinity
    let shared = false
    for (const n of mine) {
      const others = (needed.get(n.item) ?? 0) - l.quantity * n.per
      const room = (available.get(n.item) ?? 0) - others
      max = Math.min(max, Math.max(0, Math.floor(room / n.per + 1e-9)))
      if ((users.get(n.item) ?? 0) > 1) shared = true
    }
    return { ...l, max, short: l.quantity > max, shared }
  })
  const pools = [...needed.entries()].map(([item, n]) => ({ item, available: available.get(item) ?? 0, needed: n }))
  return { ok: pools.every((p) => p.needed <= p.available + 1e-9), lines: out, pools }
}

/** The cart as it would be after `change`, checked against live stock. */
export async function cartStock(
  scope: any, cartId: string, change?: CartChange,
): Promise<CartStock & { completed: boolean; /** A "set" change: the line's quantity before it. */ was: number | null }> {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)
  /* No cart yet (the first add creates it): only the change is checked. */
  const { data: carts } = cartId
    ? await query.graph({
        entity: "cart",
        fields: ["id", "completed_at", "items.id", "items.variant_id", "items.quantity", "items.variant_title", "items.product_title"],
        filters: { id: cartId },
      })
    : { data: [] }
  const cart = (carts as any[])[0]
  const lines: RawLine[] = ((cart?.items ?? []) as any[])
    .filter((i) => i?.variant_id)
    .map((i) => ({
      id: i.id, variant_id: i.variant_id, quantity: Number(i.quantity) || 0,
      size: String(i.variant_title ?? ""), product: String(i.product_title ?? ""),
    }))
  let was: number | null = null
  if (change?.kind === "set") {
    const line = lines.find((l) => l.id === change.lineId)
    if (line) { was = line.quantity; line.quantity = change.quantity }
  } else if (change?.kind === "add") {
    lines.push({ id: NEW_LINE, variant_id: change.variantId, quantity: change.quantity, size: "", product: "" })
  }

  const variantIds = [...new Set(lines.map((l) => l.variant_id))]
  const needs = new Map<string, Need[]>()
  if (variantIds.length) {
    const { data: variants } = await query.graph({
      entity: "product_variant",
      fields: [
        "id", "title", "manage_inventory", "allow_backorder", "product.title",
        "inventory_items.inventory.id", "inventory_items.required_quantity",
      ],
      filters: { id: variantIds },
    })
    for (const v of variants as any[]) {
      for (const l of lines) {
        if (l.variant_id !== v.id) continue
        if (!l.size) l.size = String(v.title ?? "")
        if (!l.product) l.product = String(v.product?.title ?? "")
      }
      if (v.manage_inventory === false || v.allow_backorder === true) continue
      const mine: Need[] = ((v.inventory_items ?? []) as any[])
        .map((ii) => ({ item: ii.inventory?.id as string, per: Number(ii.required_quantity ?? 1) || 1 }))
        .filter((n) => n.item)
      if (mine.length) needs.set(v.id, mine)
    }
  }

  const items = [...new Set([...needs.values()].flat().map((n) => n.item))]
  const available = new Map<string, number>()
  if (items.length) {
    const inventory: any = scope.resolve(Modules.INVENTORY)
    /* An explicit page size: the default is 15 rows. */
    const levels = await inventory.listInventoryLevels({ inventory_item_id: items }, { take: Math.max(100, items.length * 10) })
    for (const lv of (levels ?? []) as any[]) {
      available.set(
        lv.inventory_item_id,
        (available.get(lv.inventory_item_id) ?? 0) + Number(lv.stocked_quantity ?? 0) - Number(lv.reserved_quantity ?? 0),
      )
    }
  }
  return { ...poolStock(lines, needs, available), completed: !!cart?.completed_at, was }
}

/* "QP", "½ LB", "LB" read well in a sentence; "Box of 30" doesn't. */
const sizeWord = (size: string) => (size && size.length <= 6 ? ` ${size}` : "")

/** Why a line can't take the quantity asked for. */
export function shortLineMessage(line: StockLine): string {
  const max = line.max ?? 0
  if (max <= 0) return line.shared ? "None left: the rest of this stock is already in your cart." : "Sold out."
  return `Only ${max}${sizeWord(line.size)} left${line.shared ? " with what's already in your cart" : ""}.`
}

/** Why the order can't be placed. Kept short: the storefront reads it from the response body. */
export function shortCartMessage(stock: CartStock): string {
  const short = stock.lines.filter((l) => l.short)
  if (short.length === 1) {
    const l = short[0]
    const name = [l.product, l.size].filter(Boolean).join(" ") || "One item"
    return (l.max ?? 0) <= 0
      ? `${name} just sold out. Remove it from your cart to place the order.`
      : `${name}: only ${l.max} left now. Lower it in your cart to place the order.`
  }
  return `${short.length || "Some"} items in your cart have less stock now. Update your cart to place the order.`
}

/* ── One checkout at a time per stock item ─────────────────────────────
 * Two orders placed in the same second could both pass the check before
 * either reserved its stock. Checkouts that touch the same stock item
 * queue here, inside this server process (one backend instance serves
 * the store). A wait that runs out goes ahead unlocked: the check has
 * still run, and Medusa still refuses a line bigger than the shelf. */
const tails = new Map<string, Promise<void>>()

export async function withStockLocks<T>(keys: string[], job: () => Promise<T>, waitMs = 20000): Promise<T> {
  const releases: (() => void)[] = []
  const deadline = Date.now() + waitMs
  for (const key of [...new Set(keys)].sort()) {
    const before = tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const mine = new Promise<void>((r) => { release = r })
    const tail = before.then(() => mine)
    tails.set(key, tail)
    releases.push(() => { release(); if (tails.get(key) === tail) tails.delete(key) })
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([before, new Promise<void>((r) => { timer = setTimeout(r, Math.max(0, deadline - Date.now())) })])
    clearTimeout(timer)
  }
  try {
    return await job()
  } finally {
    for (const r of releases) r()
  }
}
