import { ContainerRegistrationKeys, Modules, QueryContext } from "@medusajs/framework/utils"
import { MBS_SETTINGS_MODULE } from "../modules/mbs-settings"
import { loadCategoryTree, productPath, type PathCategory } from "./category-tree"
import { formatGrams } from "./label-weight"
import { DEFAULT_FEES_BY_GRAMS } from "./prepack-defaults"

/**
 * Pre-packed flower (owner, 2026-12-17). A buyer with the switch on
 * (customer.metadata.prepack_enabled, set in admin like labels_enabled)
 * can have a bulk flower size (QP / ½ LB / LB) weighed into retail packs
 * (1g … 28g) by the warehouse. Grams the packs don't use ship as one
 * labelled bulk bag.
 *
 * Price (owner): a fee per pack, per size (MBS Settings → Pre-pack), folded
 * into the line's unit price, so the cart, order summary and $/g show one
 * flower price. QuickBooks and the buyer's PDF invoice split it back out
 * into flower + one "Pre-pack service" line (fee_per_unit on the line).
 *
 * Nothing hardcoded: sizes are the gram-weight label formats (as the
 * Packaging Planner); the grams to split are the size's own net grams
 * (variant metadata net_grams: QP 113, ½ LB 227, LB 454; owner,
 * 2026-12-17: "should be 113 g", not the Planner's 110 usable); eligible
 * products are the ones whose category path prints labels and whose size
 * is bigger than the largest pack.
 *
 * The split lives on the cart line (metadata.prepack) and is copied onto
 * the order line by Medusa. Only our routes may write it: the middleware
 * refuses metadata.prepack on Medusa's own line-item routes.
 */
export const PREPACK_SETTINGS_KEY = "prepack"
const LABEL_FORMATS_KEY = "label_formats"


export type PrepackSize = { id: string; label: string; grams: number; fee: number }
export type PrepackConfig = { sizes: PrepackSize[] }
export type PrepackPack = { id: string; label: string; grams: number; count: number; fee: number }
export type PrepackMeta = {
  v: 1
  packs: PrepackPack[]
  /** Grams split for one unit of this line: the size's net grams (QP 113). */
  usable_grams: number
  used_grams: number
  leftover_grams: number
  /** Packing fees for one unit of the line; unit_price = base_unit_price + fee_per_unit. */
  fee_per_unit: number
  base_unit_price: number
  pool_units: number
  /** The size's net grams (113.4 for a QP): the cart's $/g. */
  net_grams: number
}

const round2 = (n: number) => Math.round(n * 100) / 100
const round1 = (n: number) => Math.round(n * 10) / 10

function readAmounts(raw: unknown, key: "fees" | "owner_fees" | "costs"): Record<string, number> {
  const out: Record<string, number> = {}
  const v = ((raw ?? {}) as Record<string, any>)[key] ?? {}
  for (const [k, c] of Object.entries(v as Record<string, unknown>)) {
    if (c === null || c === "") continue
    const n = Number(c)
    if (Number.isFinite(n) && n >= 0) out[k] = round2(n)
  }
  return out
}
/** The fee a buyer pays per pack, by label format id. */
export const readPrepackFees = (raw: unknown) => readAmounts(raw, "fees")
/** The fee Owner Stores buyers pay per pack (owner, 2026-12-17: started as a
 *  copy of Our cost). A size left blank charges them the standard fee. */
export const readPrepackOwnerFees = (raw: unknown) => readAmounts(raw, "owner_fees")
/** The pricing mode whose buyers pay the Owner Stores fee (customer.metadata.pricing_mode). */
export const OWNER_STORES_MODE = "owner_stores"
/** What a pack costs us (jar / bag + label), by label format id: Analytics'
 *  packing profit (owner, 2026-12-17). Internal: never sent to the store. */
export const readPrepackCosts = (raw: unknown) => readAmounts(raw, "costs")

/** Gram-weight label formats (1g … 28g), in the Labels tab's order, with
 *  the fee this buyer pays: Owner Stores buyers their own fee where one is
 *  set, everyone else (and blank sizes) the standard fee. */
export function prepackSizes(formatsRaw: unknown, prepackRaw: unknown, pricingMode?: string | null): PrepackSize[] {
  const fees = readPrepackFees(prepackRaw)
  const ownerFees = pricingMode === OWNER_STORES_MODE ? readPrepackOwnerFees(prepackRaw) : {}
  return (Array.isArray(formatsRaw) ? formatsRaw : [])
    .filter((f: any) => f?.id && f?.archived !== true)
    .map((f: any, i: number) => ({ f, i, grams: formatGrams(f) }))
    .filter((x: any) => x.grams != null && x.grams > 0)
    .sort((a: any, b: any) => (Number(a.f.order) || a.i) - (Number(b.f.order) || b.i) || a.grams - b.grams)
    .map(({ f, grams }: any) => ({
      id: String(f.id),
      label: String(f.label ?? f.id),
      grams,
      fee: ownerFees[String(f.id)] ?? fees[String(f.id)] ?? DEFAULT_FEES_BY_GRAMS[String(grams)] ?? 0,
    }))
}

/** The buyer's pricing mode, as checkout stamps it on orders. */
export const pricingModeOf = (metadata: unknown): string | null =>
  ((metadata ?? {}) as Record<string, any>).pricing_mode ?? null

/** Pack sizes and the fees `pricingMode`'s buyers pay. */
export async function loadPrepackConfig(scope: any, pricingMode?: string | null): Promise<PrepackConfig> {
  const settings: any = scope.resolve(MBS_SETTINGS_MODULE)
  const [formatsRaw, prepackRaw] = await Promise.all([
    settings.getSetting(LABEL_FORMATS_KEY).catch(() => null),
    settings.getSetting(PREPACK_SETTINGS_KEY).catch(() => null),
  ])
  return { sizes: prepackSizes(formatsRaw, prepackRaw, pricingMode) }
}

function setting(path: PathCategory[], key: string): unknown {
  for (let i = path.length - 1; i >= 0; i--) {
    const v = path[i].metadata?.[key]
    if (v !== undefined && v !== null && v !== "") return v
  }
  return undefined
}

export type PrepackCustomer = { id: string; email?: string; metadata: Record<string, any>; groupIds: string[] }

/** The signed-in buyer, if approved and switched on for pre-packing. */
export async function prepackCustomer(scope: any, customerId: string | undefined):
  Promise<{ ok: true; customer: PrepackCustomer } | { ok: false; status: number; message: string }> {
  if (!customerId) return { ok: false, status: 401, message: "Sign in required" }
  const customerService: any = scope.resolve(Modules.CUSTOMER)
  const [c] = await customerService.listCustomers({ id: [customerId] }, { take: 1, relations: ["groups"] }).catch(() => [])
  if (!c) return { ok: false, status: 404, message: "Customer not found" }
  const groups = (c.groups ?? []) as Array<{ id?: string; name?: string | null }>
  if (!groups.some((g) => g?.name === "approved")) return { ok: false, status: 403, message: "Approval required" }
  const metadata = (c.metadata ?? {}) as Record<string, any>
  if (metadata.prepack_enabled !== true) {
    return { ok: false, status: 403, message: "Pre-packing isn't switched on for this account" }
  }
  return { ok: true, customer: { id: c.id, email: c.email, metadata, groupIds: groups.map((g) => g.id).filter(Boolean) as string[] } }
}

export type PrepackVariant = {
  id: string
  product_id: string
  pool_units: number
  net_grams: number
  /** Why it can't be pre-packed, or null. */
  refused: string | null
}

/** Is this variant a bulk size of a labelled category (flower QP / ½ LB / LB)? */
export async function prepackVariant(scope: any, variantId: string, config: PrepackConfig): Promise<PrepackVariant | null> {
  return (await prepackVariants(scope, [variantId], config)).get(variantId) ?? null
}

/** prepackVariant for many variants in one query (catalog grid / bulk view, cart). */
export async function prepackVariants(scope: any, variantIds: string[], config: PrepackConfig): Promise<Map<string, PrepackVariant>> {
  const out = new Map<string, PrepackVariant>()
  if (!variantIds.length) return out
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)
  const [{ data }, tree] = await Promise.all([
    query.graph({
      entity: "product_variant",
      fields: [
        "id", "metadata", "product_id", "product.status", "product.categories.id",
        "inventory_items.required_quantity",
      ],
      filters: { id: variantIds },
    }),
    loadCategoryTree(query),
  ])
  const largest = Math.max(0, ...config.sizes.map((s) => s.grams))
  for (const v of (data as any[]) ?? []) {
    const path = productPath(tree, (v.product?.categories ?? []).map((c: any) => c.id))
    const poolUnits = Number(v.inventory_items?.[0]?.required_quantity) || 1
    const netGrams = Number(v.metadata?.net_grams) || 0
    let refused: string | null = null
    if (v.product?.status !== "published") refused = "This product isn't available"
    else if (setting(path, "labels") !== true) refused = "This product can't be pre-packed"
    else if (!(netGrams > 0) || netGrams / poolUnits <= largest) refused = "Only bulk sizes can be pre-packed"
    else if (!config.sizes.length) refused = "Pre-pack sizes aren't set up yet"
    out.set(v.id, { id: v.id, product_id: v.product_id, pool_units: poolUnits, net_grams: netGrams, refused })
  }
  return out
}

/**
 * Check a split for one unit of the line and work out its fee. `packs` is
 * { <label format id>: count }; `grams` is the size's net grams (QP 113,
 * ½ LB 227, LB 454). At least one pack; whole numbers; the packs may not
 * use more than those grams (the rest ships in a bag).
 */
export function checkSplit(config: PrepackConfig, grams: number, packs: unknown):
  { ok: true; packs: PrepackPack[]; usable: number; used: number; leftover: number; fee: number } | { ok: false; message: string } {
  if (!packs || typeof packs !== "object" || Array.isArray(packs)) return { ok: false, message: "Pick your packs" }
  const out: PrepackPack[] = []
  for (const [id, raw] of Object.entries(packs as Record<string, unknown>)) {
    const n = Number(raw)
    if (!Number.isInteger(n) || n < 0 || n > 10000) return { ok: false, message: "Pack counts must be whole numbers" }
    if (n === 0) continue
    const size = config.sizes.find((s) => s.id === id)
    if (!size) return { ok: false, message: `${id} isn't a pack size` }
    out.push({ id: size.id, label: size.label, grams: size.grams, count: n, fee: size.fee })
  }
  if (!out.length) return { ok: false, message: "Pick at least one pack" }
  out.sort((a, b) => config.sizes.findIndex((s) => s.id === a.id) - config.sizes.findIndex((s) => s.id === b.id))
  const usable = round1(grams)
  const used = round1(out.reduce((s, p) => s + p.grams * p.count, 0))
  if (used > usable + 1e-9) return { ok: false, message: `Those packs need ${used} g; a unit has ${usable} g` }
  const fee = round2(out.reduce((s, p) => s + p.fee * p.count, 0))
  return { ok: true, packs: out, usable, used, leftover: round1(usable - used), fee }
}

/** The buyer's own price for a variant (their pricing mode's price list, else Default). */
export async function buyerUnitPrice(scope: any, variantId: string, groupIds: string[]): Promise<number | null> {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)
  /* Never price without a customer in the context: Medusa then treats
   * every group rule as met and picks the cheapest list (2026-12-02). */
  const ctx = { currency_code: "usd", customer: { groups: (groupIds.length ? groupIds : ["cusgroup_none"]).map((id) => ({ id })) } }
  const { data } = await query.graph({
    entity: "product_variant",
    fields: ["id", "calculated_price.calculated_amount"],
    filters: { id: variantId },
    context: { calculated_price: QueryContext(ctx) },
  })
  const amount = Number((data as any[])[0]?.calculated_price?.calculated_amount)
  return Number.isFinite(amount) && amount > 0 ? amount : null
}

export function buildMeta(
  split: { packs: PrepackPack[]; usable: number; used: number; leftover: number; fee: number },
  base: number,
  poolUnits: number,
  netGrams: number,
): PrepackMeta {
  return {
    v: 1,
    packs: split.packs,
    usable_grams: split.usable,
    used_grams: split.used,
    leftover_grams: split.leftover,
    fee_per_unit: split.fee,
    base_unit_price: round2(base),
    pool_units: poolUnits,
    net_grams: netGrams,
  }
}

/** A line's pre-pack split, if it has one (cart or order line metadata). */
export function readPrepackMeta(metadata: unknown): PrepackMeta | null {
  const m = (metadata as Record<string, any> | null | undefined)?.prepack
  if (!m || typeof m !== "object" || !Array.isArray(m.packs)) return null
  return m as PrepackMeta
}

/**
 * Billing a pre-packed line (QuickBooks, Analytics, the invoice): the fee
 * inside one unit's price. Never more than the price itself, so a line whose
 * price was edited below its fee bills no flower rather than a negative one.
 */
export function billedFeePerUnit(meta: PrepackMeta | null, unitPrice: number): number {
  if (!meta) return 0
  return round2(Math.min(Math.max(0, Number(meta.fee_per_unit) || 0), Math.max(0, Number(unitPrice) || 0)))
}

export type PrepackBilledLine = { meta: PrepackMeta | null; unitPrice: number; quantity: number }
export type PrepackServiceLine = { amount: number; packs: number; description: string }

/**
 * The one "Pre-pack service" line of a QuickBooks invoice (owner,
 * 2026-12-18: one line for the whole invoice, not one per pack size).
 * `amount` is exactly what billedFeePerUnit took off the flower lines, summed
 * in whole cents, so flower + packing is the order's goods total. Quantity is
 * the billed quantity of each line (shipped minus returned). Null when the
 * invoice bills no packing.
 */
export function prepackServiceLine(lines: PrepackBilledLine[]): PrepackServiceLine | null {
  let cents = 0
  const sizes = new Map<string, { label: string; grams: number; count: number }>()
  for (const l of lines) {
    const qty = Number(l.quantity) || 0
    if (!l.meta || qty <= 0) continue
    const fee = billedFeePerUnit(l.meta, l.unitPrice)
    if (fee <= 0) continue
    cents += Math.round(fee * 100) * qty
    for (const p of l.meta.packs) {
      const count = (Number(p.count) || 0) * qty
      if (count <= 0) continue
      const key = String(p.id ?? p.label)
      const cur = sizes.get(key) ?? { label: p.label, grams: Number(p.grams) || 0, count: 0 }
      cur.count += count
      sizes.set(key, cur)
    }
  }
  const amount = Math.round(cents) / 100
  if (amount <= 0) return null
  const bySize = [...sizes.values()].sort((a, b) => a.grams - b.grams)
  const packs = bySize.reduce((s, x) => s + x.count, 0)
  const list = bySize.map((x) => `${x.count} × ${x.label}`).join(", ")
  return {
    amount,
    packs,
    description: `Pre-pack service · ${packs} ${packs === 1 ? "pack" : "packs"}${list ? `: ${list}` : ""}`,
  }
}

/** Packs as { size id: count }, the shape the builder sends. */
export const packCounts = (meta: PrepackMeta): Record<string, number> =>
  Object.fromEntries(meta.packs.map((p) => [p.id, p.count]))

/**
 * Keep pre-packed cart lines at the buyer's price + today's fees (their
 * pricing mode's: Owner Stores pay their own). Medusa
 * never re-prices a custom-priced line, so a pricing-mode change or a new
 * fee in MBS Settings would otherwise leave an old price in the cart. Runs
 * from /store/mbs/carts/:id/refresh (the storefront calls it on every cart
 * read). Returns how many lines changed.
 */
export async function repricePrepackLines(scope: any, cartId: string): Promise<number> {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "cart",
    fields: ["id", "customer_id", "completed_at", "items.id", "items.variant_id", "items.quantity", "items.unit_price", "items.metadata"],
    filters: { id: cartId },
  })
  const cart = (data as any[])[0]
  if (!cart || cart.completed_at) return 0
  const lines = ((cart.items ?? []) as any[]).filter((i) => readPrepackMeta(i.metadata))
  if (!lines.length) return 0

  const customerService: any = scope.resolve(Modules.CUSTOMER)
  const [c] = cart.customer_id
    ? await customerService.listCustomers({ id: [cart.customer_id] }, { take: 1, relations: ["groups"] }).catch(() => [])
    : []
  const groupIds = ((c?.groups ?? []) as Array<{ id?: string }>).map((g) => g.id).filter(Boolean) as string[]
  const config = await loadPrepackConfig(scope, pricingModeOf(c?.metadata))
  const { updateLineItemInCartWorkflow } = await import("@medusajs/medusa/core-flows")

  let changed = 0
  for (const line of lines) {
    const meta = readPrepackMeta(line.metadata)!
    const base = await buyerUnitPrice(scope, line.variant_id, groupIds)
    if (base == null) continue
    const packs = meta.packs.map((p) => ({ ...p, fee: config.sizes.find((s) => s.id === p.id)?.fee ?? p.fee }))
    const fee = round2(packs.reduce((s, p) => s + p.fee * p.count, 0))
    const price = round2(base + fee)
    if (Math.abs(price - Number(line.unit_price)) < 0.005 && meta.fee_per_unit === fee) continue
    const next: PrepackMeta = { ...meta, packs, fee_per_unit: fee, base_unit_price: round2(base) }
    await updateLineItemInCartWorkflow(scope).run({
      input: { cart_id: cart.id, item_id: line.id, update: { quantity: line.quantity, unit_price: price, metadata: { ...line.metadata, prepack: next } } },
    })
    changed++
  }
  return changed
}
