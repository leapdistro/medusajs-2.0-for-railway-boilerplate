import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { MBS_SETTINGS_MODULE } from "../modules/mbs-settings"
import { QBO_CONNECTION_MODULE } from "../modules/qbo-connection"
import { loadProfiles, findProfile } from "./profile-store"
import { getSubcategory, getVariantsForRow, type ReceivingProfile } from "./receiving-profiles"
import { buildSaveContext, slugify, type SaveContext, type TierPriceMap } from "./receiving-save"
import { rateForProfile, type ShippingRates } from "./shipping-rates"
import { baseSku } from "./sku"
import { itemsByName, itemsBySku, resolveCategoryChain, updateItemSparse } from "./qbo-api"
import { recordSkuRename } from "./sku-renames"

/**
 * Change tier (owner, 2026-12-13): moves a received product (flower
 * Exotic → Classic, say) to another sub-category of its own category
 * profile, and everything keyed on the tier with it:
 *
 *   - Medusa: category (other categories kept), handle `<tier>-<strain>`
 *     (the old one kept in metadata.previous_handles so old links and
 *     printed COA QR codes redirect), every variant's SKU (subcategory
 *     segment swapped), tier_key, shipping rate and Default price, and
 *     the inventory item's SKU (the QBO key). Stock, photos, COA, lab
 *     data and batch don't change.
 *   - QuickBooks: the SAME item gets the new SKU, the new tier's
 *     category and, when its name carries the tier ("Gelato · Exotic"),
 *     the new tier in its name. Quantity, cost and past bills/invoices
 *     stay on it. Never a second item.
 *   - Receiving history: every line of this product gets the new tier,
 *     SKU, category path and handle (an unpushed Bill then pushes to
 *     the renamed item).
 *   - sku_renames: old → new base SKU, so invoices for orders placed
 *     under the old SKU find the renamed item (qbo-order-push.ts).
 *   - Group and Owner prices: re-applied by the receiving price
 *     subscribers on `receiving.tier_changed`.
 *
 * Everything is checked before anything is written: the target tier
 * exists and has the same sizes and a price for each, no other product
 * or inventory item has the new SKUs or handle, and QuickBooks has no
 * other item with the new SKU. QuickBooks is renamed first; if it
 * doesn't answer, nothing changes. If a Medusa write then fails, the
 * writes already made (and the QBO rename) are put back.
 */

export type ExistingProduct = { id: string; title: string; handle: string }

export class TierSwitchError extends Error {
  /** Set when the strain already exists in the target tier: the caller
   *  can offer "Add to the existing one" (lib/tier-combine.ts). */
  existing?: ExistingProduct
  constructor(message: string, public status = 400, existing?: ExistingProduct) {
    super(message)
    if (existing) this.existing = existing
  }
}

type Variant = {
  id: string
  sku: string | null
  weight: number | null
  metadata: Record<string, any> | null
  price_set?: { id: string; prices?: Array<{ id: string; amount: any; currency_code: string; price_list_id?: string | null }> }
  inventory_items?: Array<{ inventory?: { id: string; sku: string | null } }>
}

export type TierSwitchPlan = {
  productId: string
  title: string
  profileKey: string
  from: { key: string; label: string; categoryId: string; medusaName: string }
  to: { key: string; label: string; categoryId: string; medusaName: string }
  handle: { from: string; to: string }
  categoryIds: { from: string[]; to: string[] }
  inventoryItemId: string
  baseSku: { from: string; to: string }
  categoryPath: string[]
  variants: Array<{
    id: string; sizeKey: string; label: string
    sku: { from: string; to: string }
    price: { priceId: string; from: number | null; to: number }
    shipping: { fromCents: number | null; toCents: number | null; toUsd: number | null }
    metadata: { from: Record<string, any>; to: Record<string, any> }
  }>
  qbo: { status: "rename"; itemId: string; syncToken: string; name: { from: string; to: string }; parentFrom: string | null } | { status: "none" | "not-connected" }
  /** Receiving records with a line for this product, and how many lines. */
  history: Array<{ id: string; invoice: string; lines: number; billed: boolean }>
  warnings: string[]
}

const num = (v: any): number | null => {
  const n = Number(v?.value ?? v?.numeric ?? v)
  return Number.isFinite(n) ? n : null
}

/** Swaps the leading `prefixFrom` of a SKU for `prefixTo`. */
function swapPrefix(sku: string, prefixFrom: string, prefixTo: string): string | null {
  if (sku === prefixFrom) return prefixTo
  return sku.startsWith(`${prefixFrom}-`) ? `${prefixTo}${sku.slice(prefixFrom.length)}` : null
}

/** Tests replace the profile lookup (it reads Medusa's category tree). */
export const __test: { profileFor: null | ((container: any, variants: any[], categoryIds: string[]) => Promise<any>) } = { profileFor: null }

async function profileFor(container: any, variants: Variant[], categoryIds: string[]): Promise<{ profile: ReceivingProfile; ctx: SaveContext; fromKey: string } | null> {
  if (__test.profileFor) return __test.profileFor(container, variants, categoryIds)
  const key = variants.map((v) => v.metadata?.profile_key).find((k) => typeof k === "string")
  const candidates: ReceivingProfile[] = key
    ? [await findProfile(container, key)].filter(Boolean) as ReceivingProfile[]
    : (await loadProfiles(container)).profiles
  for (const p of candidates) {
    if (p.pricingModel !== "tier") continue
    try {
      const settings: any = container.resolve(MBS_SETTINGS_MODULE)
      const tierPrices = (p.tierPricesSettingKey ? await settings.getSetting(p.tierPricesSettingKey) : null) as TierPriceMap | null
      const shippingRates = (await settings.getSetting("shipping_rates")) as ShippingRates | null
      const ctx = await buildSaveContext(container, 0, tierPrices ?? ({} as TierPriceMap), shippingRates, p)
      const fromKey = Object.keys(ctx.subcategoryIds).find((k) => categoryIds.includes(ctx.subcategoryIds[k]))
      if (fromKey) return { profile: ctx.profile as unknown as ReceivingProfile, ctx, fromKey }
    } catch { /* try the next profile */ }
  }
  return null
}

/** Read-only: works out the switch and checks it. Throws TierSwitchError. */
export async function planTierSwitch(container: any, productId: string, toKey: string): Promise<TierSwitchPlan> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [p] } = await query.graph({
    entity: "product",
    fields: [
      "id", "title", "handle", "metadata", "categories.id",
      "variants.id", "variants.sku", "variants.weight", "variants.metadata",
      "variants.price_set.id", "variants.price_set.prices.id", "variants.price_set.prices.amount",
      "variants.price_set.prices.currency_code", "variants.price_set.prices.price_list_id",
      "variants.inventory_items.inventory.id", "variants.inventory_items.inventory.sku",
    ],
    filters: { id: productId },
  })
  if (!p) throw new TierSwitchError("Product not found.", 404)
  const variants = (p.variants ?? []) as Variant[]
  const categoryIds = ((p.categories ?? []) as any[]).map((c) => String(c.id))

  const found = await profileFor(container, variants, categoryIds)
  if (!found) throw new TierSwitchError("This product isn't in a tier of a tier-priced category, so its tier can't be switched here.")
  const { profile, ctx, fromKey } = found
  if (toKey === fromKey) throw new TierSwitchError(`It's already in ${getSubcategory(profile, fromKey).label}.`)
  const toCategoryId = ctx.subcategoryIds[toKey]
  if (!toCategoryId) throw new TierSwitchError(`"${toKey}" isn't a tier of ${profile.displayName}.`)
  const fromSub = getSubcategory(profile, fromKey)
  const toSub = getSubcategory(profile, toKey)

  /* Same sizes on both sides, and a Default price for each. */
  const defsFrom = getVariantsForRow(profile, fromKey)
  const defsTo = getVariantsForRow(profile, toKey)
  const sizesFrom = defsFrom.map((d) => d.sizeKey).sort().join(",")
  const sizesTo = defsTo.map((d) => d.sizeKey).sort().join(",")
  if (sizesFrom !== sizesTo) {
    throw new TierSwitchError(`${toSub.label} is sold in different sizes (${sizesTo}) than ${fromSub.label} (${sizesFrom}), so products can't move between them.`)
  }
  const prices = (ctx.tierPrices as any)[toKey] as Record<string, number> | undefined

  /* SKUs: swap the tier part of the existing SKU, keep the rest. */
  const scope = { category: profile.parentCategoryName, branch: profile.qboCategoryBranch }
  const prefixFrom = baseSku({ ...scope, subcategory: fromSub.medusaName })
  const prefixTo = baseSku({ ...scope, subcategory: toSub.medusaName })
  const inv = variants[0]?.inventory_items?.[0]?.inventory
  if (!inv?.id) throw new TierSwitchError("This product has no inventory item linked, so it can't be switched.")
  const otherInv = variants.flatMap((v) => (v.inventory_items ?? []).map((i) => i.inventory?.id)).find((id) => id && id !== inv.id)
  if (otherInv) throw new TierSwitchError("This product's sizes don't share one stock pool, so it wasn't made by receiving. Change it in Medusa instead.")
  const baseFrom = String(inv.sku ?? "")
  const baseTo = swapPrefix(baseFrom, prefixFrom, prefixTo)
  if (!baseTo) throw new TierSwitchError(`Its SKU "${baseFrom}" doesn't start with "${prefixFrom}", so the new SKU can't be worked out. Change it in Medusa instead.`)

  const planVariants: TierSwitchPlan["variants"] = []
  for (const v of variants) {
    const meta = (v.metadata ?? {}) as Record<string, any>
    const sizeKey = String(meta.size_key ?? "")
    const def = defsTo.find((d) => d.sizeKey === sizeKey)
    if (!def) throw new TierSwitchError(`Size "${v.sku}" has no size key that ${toSub.label} sells.`)
    const skuTo = v.sku ? swapPrefix(v.sku, prefixFrom, prefixTo) : null
    if (!skuTo) throw new TierSwitchError(`Size SKU "${v.sku}" doesn't start with "${prefixFrom}".`)
    const price = Number(prices?.[sizeKey])
    if (!Number.isFinite(price) || price <= 0) {
      throw new TierSwitchError(`${toSub.label} has no Default price for ${def.label}. Set it in MBS Settings → Default Prices first.`)
    }
    const base = (v.price_set?.prices ?? []).find((x) => x.currency_code === "usd" && !x.price_list_id)
    if (!base?.id) throw new TierSwitchError(`Size ${def.label} has no Default price row to change.`)
    const usd = rateForProfile(ctx.shippingRates, profile, toKey, sizeKey)
    const metaTo: Record<string, any> = { ...meta, tier_key: toKey, profile_key: meta.profile_key ?? profile.key }
    if (usd != null) metaTo.shipping_rate_usd = usd
    else delete metaTo.shipping_rate_usd
    planVariants.push({
      id: v.id, sizeKey, label: def.label,
      sku: { from: String(v.sku), to: skuTo },
      price: { priceId: base.id, from: num(base.amount), to: price },
      shipping: { fromCents: v.weight ?? null, toCents: usd != null ? Math.round(usd * 100) : null, toUsd: usd },
      metadata: { from: meta, to: metaTo },
    })
  }

  /* The same strain already in the target tier (by address, or owning
   * the new SKUs) can't be a second product: offer to add to it. */
  const productService: any = container.resolve(Modules.PRODUCT)
  const clash = ((await productService.listProductVariants({ sku: planVariants.map((v) => v.sku.to) }, { take: 20, relations: ["product"] })) as any[])
    .filter((v) => v.product_id !== productId && v.product?.id !== productId)
  const strainSlug = slugify(p.title ?? "")
  const plain = `${toKey}-${strainSlug}`
  const subHandle = ctx.subcategoryHandles[toKey]
  const scoped = subHandle && subHandle !== toKey ? `${subHandle}-${strainSlug}` : `${ctx.enumRootHandle}-${toKey}-${strainSlug}`
  const clashIds = [...new Set(clash.map((v) => String(v.product_id ?? v.product?.id)))]
  const { data: taken } = await query.graph({ entity: "product", fields: ["id", "title", "handle", "categories.id"], filters: { handle: [plain, scoped] } })
  const { data: clashing } = clashIds.length
    ? await query.graph({ entity: "product", fields: ["id", "title", "handle", "categories.id"], filters: { id: clashIds } })
    : { data: [] as any[] }
  const others = [...(taken as any[]), ...(clashing as any[])].filter((x) => x.id !== productId)
  const sameTier = others.find((x) => (x.categories ?? []).some((c: any) => c.id === toCategoryId))
  if (sameTier) {
    throw new TierSwitchError(
      `There's already a "${sameTier.title}" in ${toSub.label}. Moving this one there would make two, so instead you can add this stock to that one.`,
      409,
      { id: sameTier.id, title: sameTier.title, handle: sameTier.handle },
    )
  }
  if (clash.length) {
    throw new TierSwitchError(`${clash.map((v) => `${v.sku} belongs to "${v.product?.title ?? v.product_id}"`).join("; ")}. Is this strain already in ${toSub.label}?`, 409)
  }
  const inventoryService: any = container.resolve(Modules.INVENTORY)
  const invClash = ((await inventoryService.listInventoryItems({ sku: baseTo }, { take: 5 })) as any[]).filter((i) => i.id !== inv.id)
  if (invClash.length) throw new TierSwitchError(`Another stock item already has SKU ${baseTo}. Is this strain already in ${toSub.label}?`, 409)

  /* Handle: `<tier>-<strain>` like a new receiving; the category-scoped
   * form when another category owns that one. The same strain already
   * in the target tier is a refusal, not a merge. */
  let handleTo = plain
  if (others.some((x) => x.handle === plain)) handleTo = scoped
  if (others.some((x) => x.handle === handleTo)) throw new TierSwitchError(`Another product already uses the address ${handleTo}.`, 409)
  if (p.handle === handleTo) handleTo = p.handle

  const branch = profile.qboCategoryBranch ? [profile.qboCategoryBranch] : []
  const categoryPath = [profile.parentCategoryName, ...branch, toSub.medusaName]

  /* QuickBooks: the item with the old SKU is renamed; any item already
   * on the new SKU would become a duplicate, so that's refused. */
  const warnings: string[] = []
  let qboPlan: TierSwitchPlan["qbo"] = { status: "not-connected" }
  const qbo: any = container.resolve(QBO_CONNECTION_MODULE)
  const [conn] = await qbo.listQboConnections({}, { take: 1 })
  if (conn) {
    let olds: any[], news: any[]
    try {
      ;[olds, news] = await Promise.all([itemsBySku(qbo, conn, baseFrom), itemsBySku(qbo, conn, baseTo)])
    } catch (e: any) {
      throw new TierSwitchError(`QuickBooks didn't answer (${e?.message ?? "error"}). Nothing was changed; try again in a minute.`, 503)
    }
    if (news.length) {
      throw new TierSwitchError(`QuickBooks already has an item with SKU ${baseTo} ("${news[0].Name}"). Switching would make two. Merge or rename it in QuickBooks first.`, 409)
    }
    if (olds.length > 1) warnings.push(`QuickBooks has ${olds.length} items with SKU ${baseFrom}; the oldest ("${olds[0].Name}") is renamed.`)
    const item = olds[0]
    if (item) {
      const fromName = String(item.Name ?? "")
      const nameTo = renamedItemName(fromName, fromSub.label, toSub.label, profile.qboCategoryBranch)
      qboPlan = {
        status: "rename", itemId: String(item.Id), syncToken: String(item.SyncToken),
        name: { from: fromName, to: nameTo }, parentFrom: item.ParentRef?.value ? String(item.ParentRef.value) : null,
      }
    } else {
      qboPlan = { status: "none" }
    }
  }

  /* Receiving lines of this product. */
  const pg: any = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(
    `select r.id, r.invoice_number, r.qbo_bill_id, count(*)::int as n
       from receiving_record r, jsonb_array_elements(r.line_results::jsonb) l
      where r.deleted_at is null and l->>'productId' = ?
      group by r.id, r.invoice_number, r.qbo_bill_id`,
    [productId],
  )

  return {
    productId, title: p.title, profileKey: profile.key,
    from: { key: fromKey, label: fromSub.label, categoryId: ctx.subcategoryIds[fromKey], medusaName: fromSub.medusaName },
    to: { key: toKey, label: toSub.label, categoryId: toCategoryId, medusaName: toSub.medusaName },
    handle: { from: p.handle, to: handleTo },
    categoryIds: { from: categoryIds, to: categoryIds.map((id) => (id === ctx.subcategoryIds[fromKey] ? toCategoryId : id)) },
    inventoryItemId: inv.id,
    baseSku: { from: baseFrom, to: baseTo },
    categoryPath,
    variants: planVariants,
    qbo: qboPlan,
    history: (rows as any[]).map((r) => ({ id: r.id, invoice: r.invoice_number, lines: r.n, billed: !!r.qbo_bill_id })),
    warnings,
  }
}

/** "Gelato · Exotic" → "Gelato · Classic"; "Gelato · CBD Exotic" →
 *  "Gelato · CBD Classic"; a plain or hand-made name stays. */
export function renamedItemName(name: string, fromLabel: string, toLabel: string, branch?: string): string {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const re = new RegExp(`( · (?:${branch ? `${esc(branch)} ` : ""})?)${esc(fromLabel)}$`, "i")
  return re.test(name) ? name.replace(re, `$1${toLabel}`) : name
}

/** Applies a plan made by planTierSwitch (call it straight after). */
export async function applyTierSwitch(container: any, plan: TierSwitchPlan, by: { userId: string | null; name?: string | null }): Promise<{ qbo: string }> {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const undo: Array<() => Promise<void>> = []
  const qbo: any = container.resolve(QBO_CONNECTION_MODULE)
  let qboNote = plan.qbo.status === "not-connected" ? "QuickBooks isn't connected." : "No QuickBooks item yet; the next push uses the new SKU."

  /* 1. QuickBooks first: if it refuses, nothing else changes. */
  if (plan.qbo.status === "rename") {
    const q = plan.qbo
    const [conn] = await qbo.listQboConnections({}, { take: 1 })
    if (!conn) throw new TierSwitchError("QuickBooks was disconnected. Nothing was changed.", 503)
    let parentTo: string | undefined
    try {
      parentTo = await resolveCategoryChain(qbo, conn, plan.categoryPath)
    } catch (e: any) {
      throw new TierSwitchError(`QuickBooks category ${plan.categoryPath.join(" › ")} couldn't be found or made (${e?.message}). Nothing was changed.`, 503)
    }
    let name = q.name.to
    if (name !== q.name.from) {
      const dup = (await itemsByName(qbo, conn, name).catch(() => [])).filter((i) => String(i.Id) !== q.itemId)
      if (dup.length) name = q.name.from
    }
    let updated: any
    try {
      updated = await updateItemSparse(qbo, conn, {
        Id: q.itemId, SyncToken: q.syncToken,
        Sku: plan.baseSku.to.slice(0, 100),
        ...(name !== q.name.from ? { Name: name } : {}),
        ...(parentTo ? { ParentRef: { value: parentTo }, SubItem: true } : {}),
      })
    } catch (e: any) {
      throw new TierSwitchError(`QuickBooks refused the rename (${e?.message ?? "error"}). Nothing was changed.`, 502)
    }
    undo.push(async () => {
      await updateItemSparse(qbo, conn, {
        Id: q.itemId, SyncToken: String(updated?.SyncToken ?? q.syncToken),
        Sku: plan.baseSku.from.slice(0, 100),
        ...(name !== q.name.from ? { Name: q.name.from } : {}),
        ...(q.parentFrom ? { ParentRef: { value: q.parentFrom }, SubItem: true } : {}),
      })
    })
    qboNote = `QuickBooks item "${name}" now has SKU ${plan.baseSku.to}${parentTo ? ` under ${plan.categoryPath.join(" › ")}` : ""}.`
  }

  const productService: any = container.resolve(Modules.PRODUCT)
  const inventoryService: any = container.resolve(Modules.INVENTORY)
  const pricingService: any = container.resolve(Modules.PRICING)
  const pg: any = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  try {
    /* 2. Stock item SKU (the QBO key). */
    await inventoryService.updateInventoryItems({ id: plan.inventoryItemId, sku: plan.baseSku.to })
    undo.push(() => inventoryService.updateInventoryItems({ id: plan.inventoryItemId, sku: plan.baseSku.from }))

    /* 3. Sizes: SKU, tier_key, shipping rate. */
    for (const v of plan.variants) {
      await productService.updateProductVariants(v.id, {
        sku: v.sku.to,
        metadata: v.metadata.to,
        ...(v.shipping.toCents != null ? { weight: v.shipping.toCents } : {}),
      })
      undo.push(() => productService.updateProductVariants(v.id, {
        sku: v.sku.from, metadata: v.metadata.from,
        ...(v.shipping.toCents != null ? { weight: v.shipping.fromCents } : {}),
      }))
    }

    /* 4. Default prices. Group and Owner prices follow (step 7). */
    await pricingService.updatePrices(plan.variants.map((v) => ({ id: v.price.priceId, amount: v.price.to })))
    undo.push(() => pricingService.updatePrices(plan.variants.filter((v) => v.price.from != null).map((v) => ({ id: v.price.priceId, amount: v.price.from }))))

    /* 5. Product: category, handle, the old handle for redirects, a log. */
    const [cur] = await productService.listProducts({ id: plan.productId }, { take: 1, select: ["id", "metadata"] })
    const curMetaBefore = { ...(cur?.metadata ?? {}) }
    const meta = { ...(cur?.metadata ?? {}) } as Record<string, any>
    const previous = new Set<string>(Array.isArray(meta.previous_handles) ? meta.previous_handles : [])
    if (plan.handle.from !== plan.handle.to) previous.add(plan.handle.from)
    previous.delete(plan.handle.to)
    const log = Array.isArray(meta.tier_changes) ? meta.tier_changes : []
    const metaTo = {
      ...meta,
      previous_handles: [...previous],
      tier_changes: [...log, { from: plan.from.key, to: plan.to.key, at: new Date().toISOString(), by: by.name || by.userId || null, sku_from: plan.baseSku.from, sku_to: plan.baseSku.to }].slice(-20),
    }
    await productService.updateProducts(plan.productId, { handle: plan.handle.to, category_ids: plan.categoryIds.to, metadata: metaTo })
    undo.push(() => productService.updateProducts(plan.productId, { handle: plan.handle.from, category_ids: plan.categoryIds.from, metadata: curMetaBefore }))
  } catch (e: any) {
    logger.error(`[tier-switch] ${plan.productId} failed, undoing: ${e?.message}`)
    for (const u of undo.reverse()) {
      try { await u() } catch (e2: any) { logger.error(`[tier-switch] undo step failed: ${e2?.message}`) }
    }
    throw new TierSwitchError(`The switch failed and was undone: ${e?.message ?? "error"}`, 500)
  }

  /* 6. Receiving history lines + the SKU map. After the product change
   *    these are bookkeeping: a failure is logged and reported, not undone. */
  const issues: string[] = []
  try {
    await pg.raw(
      `update receiving_record r
          set line_results = (
            select jsonb_agg(case when l->>'productId' = ? then
                     l || jsonb_build_object('tier', ?::text, 'tierLabel', ?::text, 'baseSku', ?::text,
                                             'productHandle', ?::text, 'categoryPath', ?::jsonb)
                   else l end order by o)
              from jsonb_array_elements(r.line_results::jsonb) with ordinality as t(l, o)),
              updated_at = now()
        where r.deleted_at is null
          and exists (select 1 from jsonb_array_elements(r.line_results::jsonb) l where l->>'productId' = ?)`,
      [plan.productId, plan.to.key, plan.to.label, plan.baseSku.to, plan.handle.to, JSON.stringify(plan.categoryPath), plan.productId],
    )
  } catch (e: any) {
    issues.push(`receiving history not updated (${e?.message})`)
  }
  try {
    await recordSkuRename(container, { from: plan.baseSku.from, to: plan.baseSku.to, product_id: plan.productId, at: new Date().toISOString() })
  } catch (e: any) {
    issues.push(`SKU map not updated (${e?.message})`)
  }

  /* 7. Group (Chain of Stores, Low Volume, Distro) and Owner prices. */
  try {
    const eventBus: any = container.resolve(Modules.EVENT_BUS)
    await eventBus.emit({ name: "receiving.tier_changed", data: { profile_key: plan.profileKey, product_id: plan.productId } })
  } catch (e: any) {
    issues.push(`group prices not re-applied (${e?.message}); use Save & Apply in MBS Settings`)
  }
  if (issues.length) logger.warn(`[tier-switch] ${plan.productId}: ${issues.join("; ")}`)
  logger.info(`[tier-switch] ${plan.title}: ${plan.from.label} → ${plan.to.label}, ${plan.baseSku.from} → ${plan.baseSku.to}, ${plan.handle.from} → ${plan.handle.to}`)
  return { qbo: qboNote + (issues.length ? ` Note: ${issues.join("; ")}.` : "") }
}

export type { SaveContext }

/** The product's tier and the tiers it can move to (same sizes). */
export async function tierOptions(container: any, productId: string): Promise<{
  from: { key: string; label: string } | null
  tiers: Array<{ key: string; label: string; medusaName: string }>
  profileKey?: string
  reason?: string
}> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [p] } = await query.graph({
    entity: "product",
    fields: ["id", "categories.id", "variants.id", "variants.metadata"],
    filters: { id: productId },
  })
  if (!p) return { from: null, tiers: [], reason: "Product not found." }
  const found = await profileFor(container, (p.variants ?? []) as Variant[], ((p.categories ?? []) as any[]).map((c) => String(c.id)))
  if (!found) return { from: null, tiers: [], reason: "Not in a tier of a tier-priced category." }
  const { profile, ctx, fromKey } = found
  const sizes = (k: string) => getVariantsForRow(profile, k).map((d) => d.sizeKey).sort().join(",")
  const fromSizes = sizes(fromKey)
  const tiers = profile.subcategories
    .filter((s: any) => s.key !== fromKey && ctx.subcategoryIds[s.key] && sizes(s.key) === fromSizes)
    .map((s: any) => ({ key: s.key, label: s.label, medusaName: s.medusaName }))
  return { from: { key: fromKey, label: getSubcategory(profile, fromKey).label }, tiers, profileKey: profile.key }
}
