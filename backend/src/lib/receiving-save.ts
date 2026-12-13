import {
  ContainerRegistrationKeys,
  Modules,
  ProductStatus,
} from "@medusajs/framework/utils"
import { createProductsWorkflow } from "@medusajs/medusa/core-flows"
import { MBS_ATTRIBUTES_MODULE } from "../modules/mbs-attributes"
import { baseSku, generateSku } from "./sku"
import { FLOWER_PROFILE, getSubcategory, getVariantDef, getVariantsForRow, type ReceivingProfile } from "./receiving-profiles"
import { resolveProfileCategories } from "./profile-store"
import { rateForProfile, type ShippingRates } from "./shipping-rates"

/**
 * Slice 2C — receiving save orchestrator.
 *
 * Each call to `saveOneRow()` either CREATES a new Medusa product (3
 * variants on a shared QP-pool inventory) or RESTOCKS an existing one
 * (increments the pool, refreshes attributes/COA). The route layer
 * loops over the payload's rows and aggregates per-row outcomes.
 *
 * Key design choices:
 * - **Pool inventory in QPs.** Single InventoryItem per strain. The 3
 *   variants link with required_quantity 1/2/4. One physical count.
 * - **Selling price from `flower_tier_prices` settings.** Variants get
 *   metadata `{ tier_linked: true, tier_key, size_key }` so a future
 *   subscriber (Slice 2E) can propagate Settings edits to all linked
 *   variants while leaving operator overrides alone.
 * - **Cost on the InventoryItem.** Medusa variants have no native
 *   `cost` field. Storing landed-cost-per-QP at the inventory level
 *   matches the spec — cost is per-strain, not per-variant.
 * - **Identity rule** (spec §3.7): `(strainName + tier)` → product.
 *   Handle = `<tier>-<strain-slug>` so the same strain in two tiers
 *   produces two distinct products.
 * - **Checked up front, then saved per row.** checkRow() runs for every
 *   row before anything is written, so a bad row stops the whole
 *   receiving. A row that still fails mid-write (network, Medusa error)
 *   doesn't abort the rest; saving again skips rows already saved on
 *   the same invoice (see the save route).
 */

/* ---- Public types — match what the admin page sends ---- */

/**
 * One row in the receiving review grid → one product save attempt.
 *
 * Field naming notes (Slice R3/R4, 2026-05-14):
 *   - `quantity` is in the profile's INPUT unit (lb for flower, box for pre-roll).
 *     Multiplied by profile.inputToPoolMultiplier to get pool units (QPs for
 *     flower, boxes for pre-roll).
 *   - `unitPrice` is cost per input unit ($/lb for flower, $/box for pre-roll).
 *   - `sellPrice` only used when profile.pricingModel === "flat" (pre-rolls).
 *     For "tier" pricing (flower), variants get prices from the tier table.
 *   - `tier` is a misleading name for non-flower profiles — generically it's
 *     the subcategory key (classic/exotic/super/... for flower, thc-a/hashholes
 *     for pre-rolls). Kept as `tier` for now to avoid a huge rename cascade;
 *     internally treated as a subcategory key.
 */
export type SaveRow = {
  strainName: string
  quantity: number
  unitPrice: number
  sellPrice?: number
  tier: string
  strainType: "Indica" | "Sativa" | "Hybrid"
  bestFor: "day" | "evening" | "night"
  effects: string[]
  coaUrl: string | null
  coaOriginalName: string | null
  thcaPercent: string | null
  totalCannabinoidsPercent: string | null
  /** Branch-specific cannabinoid % fields — populated when the receiving
   *  profile is CBD / CBG / THC-P. Storefront adapter falls back to
   *  thcaPercent for legacy records, so THC-A rows keep working
   *  unchanged. d9Percent is optional across every branch (Texas
   *  compliance formula input for CBD/CBG; informational for THC-A). */
  cbdPercent?: string | null
  cbgPercent?: string | null
  thcpPercent?: string | null
  d9Percent?: string | null
  /** Lab Sample/Test/Batch ID from the COA — printed on labels.
   *  Free-form text since lab formats vary. */
  batchId?: string | null
  /** UPC barcode — only sent by profiles where fields.upc === true
   *  (Pre-Rolls and its subcategories). Lands on variant.barcode. */
  upc?: string | null
  /** Brand name — only sent by profiles where fields.brand === true
   *  (third-party products). Puts the product in that collection. */
  brand?: string | null
}

export type TierKey = "classic" | "exotic" | "super" | "snow" | "rapper"
export type SizeKey = "qp" | "half" | "lb"

export type TierPriceMap = Record<TierKey, { qp: number; half: number; lb: number }>

export type SaveRowResult = {
  strainName: string
  tier: string                               // subcategory key — preserved for QBO push
  /** Subcategory display label ("Super", "THC-A", "Hashholes", ...) —
   *  used by QBO push for human-readable Item names + line descriptions
   *  without each consumer needing a hardcoded label map. */
  tierLabel?: string
  /** Label of the multiplier-1 variant — the pool unit. "QP" for flower,
   *  "30 ct Box" / "15 ct Box" for pre-rolls. Used by QBO push for
   *  per-pool-unit phrasing on receiving Bill line descriptions. */
  poolUnitLabel?: string
  /** "already-saved": skipped, this invoice already saved this row.
   *  "not-saved": the up-front check failed on another row, so nothing
   *  was written. Neither is stored in receiving history.
   *  "would-create" / "would-restock": a preview (nothing written). */
  action: "created" | "restocked" | "failed" | "already-saved" | "not-saved" | "would-create" | "would-restock"
  preview?: RowPreview
  productId?: string
  productHandle?: string
  inventoryItemId?: string
  /** Base SKU (size-stripped) for this strain+subcategory. Used as QBO Item SKU.
   *  Variant SKUs append the size suffix. */
  baseSku?: string
  qtyQps: number                             // pool units (QPs for flower, boxes for pre-roll). Kept name for backward compat with the order push reader.
  landedPerQp: number                        // landed cost per pool unit. Kept name for backward compat.
  sellPrices: Record<string, number> | null  // keyed by variant sizeKey; null if pricing unavailable
  /** Pool units per operator-input unit. Flower=4 (4 QPs per lb received),
   *  Pre-Rolls=1 (1 box in = 1 box pool). QBO Item is tracked in INPUT
   *  units (lb for flower, box for pre-rolls), so push uses these to
   *  convert pool numbers back to operator-meaningful units on Bills. */
  inputToPoolMultiplier?: number
  /** Singular input-unit label ("lb", "box") for descriptions. */
  inputUnitLabel?: string
  /** Sell price per INPUT unit for the QBO Item's UnitPrice default.
   *  For flower: the LB-variant price. For pre-rolls: the only variant. */
  inputUnitSellPrice?: number
  /** Medusa category hierarchy [parent, leaf] — e.g. ["Flower", "Super"]
   *  or ["Pre-Rolls", "THC-A"]. QBO push uses this to nest the Item
   *  under matching Categories in QBO's Products & Services tree. */
  categoryPath?: string[]
  error?: string
}

/* Tier/size constants moved into FLOWER_PROFILE in receiving-profiles.ts.
 * The hardcoded TIER_CATEGORY_NAME / SIZE_LABELS / SIZE_QP_MULTIPLIER /
 * SIZE_GRAMS are now derived per-profile (Slice R2 of receiving
 * generalization, 2026-05-14). Other categories (Pre-Rolls etc.) layer
 * in via their own ReceivingProfile config. */

/* SKU generation moved to src/lib/sku.ts — single source of truth used
 * across receiving + manual product flows + the QBO Item push. */

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80)
}

function asNumber(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null
  const n = typeof v === "string" ? Number(v) : v
  return Number.isFinite(n) ? n : null
}

/* ---- Shared invoice context for all rows in one save ---- */

export type { ShippingRates } from "./shipping-rates"

export type SaveContext = {
  /** Active receiving profile — drives variant axes, subcategory lookups,
   *  pricing model, and field requirements. Defaults to FLOWER_PROFILE
   *  for backward compat; Pre-Rolls etc. pass their own. */
  profile: ReceivingProfile
  /** $/lb — total invoice shipping ÷ Σ(qty_lb). 0 if no shipping. */
  shipPerLb: number
  tierPrices: TierPriceMap
  /** Per-variant flat shipping rates in USD. Resolved once per save
   *  batch from `mbs_settings.shipping_rates`. New variants get the
   *  rate × 100 (cents) stamped onto native `variant.weight` so the
   *  fulfillment provider can read it at quote time without
   *  cross-module DI. */
  shippingRates: ShippingRates | null
  /** Sales channel id to attach new products to (resolved once). */
  salesChannelId: string
  /** Stock location id to write inventory levels against (resolved once). */
  stockLocationId: string
  /** Map of subcategory-key → Medusa product_category id (resolved once).
   *  Keys are profile.subcategories[].key. A subcategory missing from the
   *  catalog has no entry; rows that use it fail with a clear error. */
  subcategoryIds: Record<string, string>
  /** Same keys → the category's handle. Used to build a collision-free
   *  product handle when another category already owns the plain one. */
  subcategoryHandles: Record<string, string>
  /** Handle of the category the subcategories hang under (e.g. flower-cbd,
   *  pre-rolls). */
  enumRootHandle: string
  /** Default shipping profile id — required link or cart checkout fails. */
  shippingProfileId: string
  /** Brand name (lowercased) → collection id, filled as rows need them
   *  (brandCollectionId), so a batch looks each brand up once. */
  brandIds?: Map<string, Promise<string>>
}

/**
 * The collection id for brand `name` (third-party products, lib/brand.ts):
 * the collection with that title in any case, else a new one (Medusa
 * makes its handle from the title). Looked up once per name per batch.
 */
export async function brandCollectionId(container: any, ctx: { brandIds?: Map<string, Promise<string>> }, name: string): Promise<string> {
  const key = name.trim().toLowerCase()
  ctx.brandIds ??= new Map()
  let id = ctx.brandIds.get(key)
  if (!id) {
    id = (async () => {
      const productModule: any = container.resolve(Modules.PRODUCT)
      const all = await productModule.listProductCollections({}, { select: ["id", "title"], take: 1000 })
      const hit = (all as Array<{ id: string; title?: string | null }>).find((c) => (c.title ?? "").trim().toLowerCase() === key)
      if (hit) return hit.id
      const created = await productModule.createProductCollections({ title: name.trim() })
      return created.id as string
    })()
    ctx.brandIds.set(key, id)
    /* A failed lookup isn't cached: the next row tries again. */
    id.catch(() => ctx.brandIds?.delete(key))
  }
  return id
}

export async function buildSaveContext(
  container: any,
  shipPerLb: number,
  tierPrices: TierPriceMap,
  shippingRates: ShippingRates | null,
  profile: ReceivingProfile = FLOWER_PROFILE,
): Promise<SaveContext> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const salesChannelService = container.resolve(Modules.SALES_CHANNEL)
  const stockLocationService = container.resolve(Modules.STOCK_LOCATION)

  const [defaultChannel] = await salesChannelService.listSalesChannels({
    name: "Default Sales Channel",
  })
  if (!defaultChannel) {
    throw new Error("Default Sales Channel not found. Run `pnpm seed` first.")
  }

  const locations = await stockLocationService.listStockLocations({}, { take: 1 })
  if (!locations || locations.length === 0) {
    throw new Error("No stock location found. Run `pnpm seed` first.")
  }

  /* Sub-categories come from the live Medusa tree merged with the
   * profile (resolveProfileCategories, the same list the receiving page
   * shows), so a sub-category added in Medusa admin can be received.
   * Profile entries with no Medusa category are dropped there; rows that
   * name one fail in saveOneRow with a clear error. */
  const resolved = await resolveProfileCategories(query, profile)
  if (!resolved.parent) {
    throw new Error(
      `"${profile.parentCategoryName}" parent category missing in Medusa. Create it (or fix the parent name in MBS Settings → Categories).`,
    )
  }
  const enumRoot = resolved.enumRoot
  if (!enumRoot) {
    throw new Error(
      `"${profile.parentCategoryName}" sub-category root (handle "${profile.subcategoryParentHandle}") missing in Medusa.`,
    )
  }
  const subcategoryIds: Record<string, string> = {}
  const subcategoryHandles: Record<string, string> = {}
  for (const sub of resolved.profile.subcategories) {
    subcategoryIds[sub.key] = sub.id
    subcategoryHandles[sub.key] = sub.handle
  }

  /* Default shipping profile — every product must link to one or
   * cart.complete() throws "shipping profiles not satisfied" at
   * checkout. Lazy-resolved here so we hit it once per save batch. */
  const fulfillmentService: any = container.resolve(Modules.FULFILLMENT)
  const profiles = await fulfillmentService.listShippingProfiles({ type: "default" })
  const shippingProfile = profiles?.[0]
  if (!shippingProfile) {
    throw new Error("No default shipping profile found. Run `pnpm seed:us` first.")
  }

  return {
    profile: resolved.profile,
    shipPerLb,
    tierPrices,
    shippingRates,
    salesChannelId: defaultChannel.id,
    stockLocationId: locations[0].id,
    subcategoryIds,
    subcategoryHandles,
    enumRootHandle: enumRoot.handle,
    shippingProfileId: shippingProfile.id,
  }
}

/* ---- Per-row check: everything that can fail before a write ---- */

/** What saveOneRow will do for a row that passed checkRow. */
export type RowPlan =
  | {
      kind: "restock"
      productId: string
      productHandle: string
      inventoryItemId: string
      existingAttrsId: string | undefined
      baseSku: string
    }
  | {
      kind: "create"
      createHandle: string
      variantDefs: ReturnType<typeof getVariantsForRow>
      proposedSkus: string[]
      baseSku: string
    }

export type RowCheck = {
  /** The row's result fields, with action "failed" until it is saved. */
  base: SaveRowResult
  plan?: RowPlan
  error?: string
}

/**
 * Read-only. Runs every check saveOneRow used to hit part-way through
 * (prices, COA, sub-category, broken inventory link, SKU collision) and
 * works out whether the row restocks or creates. The save route runs it
 * for every row before writing anything, so a bad row stops the whole
 * receiving instead of leaving the good rows saved and the rest not.
 */
export async function checkRow(
  container: any,
  row: SaveRow,
  ctx: SaveContext,
): Promise<RowCheck> {
  const strainSlug = slugify(row.strainName)
  /* Identity = (strain + tier). Same strain at different tiers
   * (Gelato classic vs Gelato exotic) IS a real case for the
   * operator — they should land as TWO distinct products, not
   * collapse into one. Earlier "strain-only" identity rule was
   * removed 2026-06-13 after audit confirmed real cross-tier
   * receipts.
   *
   * URL: handle is `${tier}-${strainSlug}` (e.g. `exotic-gelato`).
   * PDP route is `/products/<cat>/<sub>/<handle>` — `/products/
   * flower/exotic/exotic-gelato` reads slightly redundant but is
   * unambiguous and stable across re-tierings.
   *
   * Backward compat for legacy handles (created when handle was just
   * `strainSlug`): the restock lookup falls back to the bare slug AND
   * verifies the existing product's category matches the row's tier
   * before treating it as the same identity. Found legacy products
   * stay with their old handle (no rename), so URLs don't break. */
  const handle = `${row.tier}-${strainSlug}`
  const legacyHandle = strainSlug
  /* Profile-aware pool math (Slice R3/R4, 2026-05-14):
   *   - row.quantity is in INPUT units (lb for flower, boxes for pre-roll).
   *   - ctx.shipPerLb is now profile-aware (shipping ÷ total input units),
   *     keeping the legacy field name for backward compat.
   *   - pool unit = INPUT × profile.inputToPoolMultiplier (4 for flower,
   *     1 for pre-rolls). The fields qtyQps/landedPerQp keep their names
   *     for backward compat with the QBO order push reader. */
  const inputToPool = ctx.profile.inputToPoolMultiplier
  const totalQps = Math.round((row.quantity || 0) * inputToPool)
  const landedPerInputUnit = (row.unitPrice || 0) + ctx.shipPerLb
  const landedPerQp = inputToPool > 0 ? landedPerInputUnit / inputToPool : landedPerInputUnit

  /* Variant prices: branch by profile.pricingModel. "tier" looks up in
   * ctx.tierPrices[subcategoryKey]. "flat" applies row.sellPrice to the
   * single variant. */
  let sellPrices: Record<string, number> | null = null
  let priceError: string | null = null
  if (ctx.profile.pricingModel === "tier") {
    const tp = ctx.tierPrices[row.tier as TierKey]
    if (!tp) {
      priceError = `No tier price configured for "${row.tier}".`
    } else {
      /* Read sizeKeys from the tier-price entry itself rather than
       * hardcoding {qp, half, lb}. Flower entries carry qp/half/lb;
       * pre-roll entries carry 30pk / 15pk / etc. Skip non-positive
       * values so a partially-priced tier doesn't push $0 variants. */
      sellPrices = {}
      for (const [sizeKey, amt] of Object.entries(tp as Record<string, unknown>)) {
        const n = Number(amt)
        if (Number.isFinite(n) && n > 0) sellPrices[sizeKey] = n
      }
      if (Object.keys(sellPrices).length === 0) {
        priceError = `Tier "${row.tier}" has no priced sizes in ${ctx.profile.tierPricesSettingKey ?? "tier prices"}.`
        sellPrices = null
      }
    }
  } else {
    const sp = row.sellPrice
    if (!sp || sp <= 0) {
      priceError = `Sell price required for ${ctx.profile.displayName} row (per ${ctx.profile.inputUnitLabel.singular}).`
    } else {
      sellPrices = {}
      /* The typed price is per received unit (a box); each size costs
       * its share of stock units, so a Case of 24 boxes is 24 × the box
       * price. A single box-sized variant gets the typed price as is. */
      const perStockUnit = sp / (ctx.profile.inputToPoolMultiplier || 1)
      for (const v of getVariantsForRow(ctx.profile, row.tier)) {
        sellPrices[v.sizeKey] = Math.round(perStockUnit * (Number(v.multiplier) || 1) * 100) / 100
      }
    }
  }

  /* Resolve display labels for the QBO push reader: subcategory label
   * (Super / THC-A / ...) + pool-unit label (QP / 30 ct Box / ...) +
   * input-unit metadata for LB-tracking QBO Items.
   * Best-effort — if a subcategory is missing from the profile (rare),
   * fall back to the raw key. */
  let tierLabel: string | undefined
  let poolUnitLabel: string | undefined
  /* Input-unit fields drive the QBO Item's UoM. For flower: 1 lb input
   * = 4 QPs pool, so QBO Item tracked in lb. For pre-rolls: 1 box in =
   * 1 box pool, no conversion needed. */
  const inputToPoolMultiplier = ctx.profile.inputToPoolMultiplier
  const inputUnitLabel = ctx.profile.inputUnitLabel?.singular
  let inputUnitSellPrice: number | undefined
  try {
    tierLabel = getSubcategory(ctx.profile, row.tier).label
  } catch {
    tierLabel = row.tier
  }
  try {
    const variants = getVariantsForRow(ctx.profile, row.tier)
    const poolUnit = variants.find((v) => v.multiplier === 1) ?? variants[0]
    poolUnitLabel = poolUnit?.label
    /* Find the variant whose multiplier matches inputToPoolMultiplier
     * (LB for flower, only-variant for pre-rolls) — its sellPrice is
     * what QBO's Item.UnitPrice should default to. */
    const inputVariant = variants.find((v) => v.multiplier === inputToPoolMultiplier) ?? poolUnit
    if (inputVariant && sellPrices) {
      inputUnitSellPrice = sellPrices[inputVariant.sizeKey]
    }
  } catch { /* leave optional fields undefined */ }

  /* Category hierarchy for QBO Category mirroring. Profile gives us the
   * parent name + optional branch intermediate + subcategory medusaName.
   * Branch is only inserted when the profile declares qboCategoryBranch
   * (CBD / CBG) — THC-A intentionally stays `Flower > Classic` (no
   * intermediate) so existing QBO Categories keep matching after the
   * CBD/CBG rollout. */
  let subcategoryMedusaName: string | undefined
  try {
    subcategoryMedusaName = getSubcategory(ctx.profile, row.tier).medusaName
  } catch { /* leave undefined */ }
  const branchLevel: string[] = ctx.profile.qboCategoryBranch
    ? [ctx.profile.qboCategoryBranch]
    : []
  const categoryPath: string[] = subcategoryMedusaName
    ? [ctx.profile.parentCategoryName, ...branchLevel, subcategoryMedusaName]
    : [ctx.profile.parentCategoryName, ...branchLevel]

  const base: SaveRowResult = {
    strainName: row.strainName,
    tier: row.tier,
    tierLabel,
    poolUnitLabel,
    action: "failed",
    qtyQps: totalQps,
    landedPerQp,
    sellPrices,
    inputToPoolMultiplier,
    inputUnitLabel,
    inputUnitSellPrice,
    categoryPath,
  }

  if (!row.strainName?.trim()) {
    return { base, error: "Strain name is required." }
  }
  if (priceError) {
    return { base, error: priceError }
  }
  /* Every built-in category requires one; a category set up without
   * "COA required" (accessories, say) saves without. */
  if (ctx.profile.fields.coaRequired && !row.coaUrl) {
    return { base, error: "COA URL is required to save (compliance)." }
  }

  try {
    const query = container.resolve(ContainerRegistrationKeys.QUERY)

    /* 1. Find existing product by handle (= identity rule).
     *    Identity is now (strain + tier) — handle = `${tier}-${strain}`.
     *    Try the new style first; fall back to legacy `${strain}` only
     *    when its category matches the row's tier (otherwise it'd
     *    be a same-strain-different-tier product, which is a NEW
     *    identity). */
    const tierCategoryId = ctx.subcategoryIds[row.tier]
    if (!tierCategoryId) {
      return {
        base,
        error: `Sub-category "${row.tier}" doesn't exist under ${ctx.profile.parentCategoryName} in Medusa (renamed or deleted?). Fix the category, or the receiving profile, and save again.`,
      }
    }
    if (!ctx.stockLocationId) {
      return {
        base,
        error: `Default stock location not resolved. Run \`pnpm seed:us\` on the backend and retry.`,
      }
    }
    const productFields = [
      "id", "handle",
      "categories.id",
      "variants.id", "variants.inventory_items.inventory.id",
      "variants.inventory_items.inventory.sku",
      "product_attributes.id",
    ]
    /* A product only counts as this strain if it sits in this row's own
     * sub-category. Handles alone can't tell branches apart: CBD Classic
     * and CBG Classic both produce `classic-<strain>`, so without the
     * category check a CBG receiving would restock the CBD product.
     *
     * When another category already owns the plain handle, a new product
     * takes the category-scoped one instead (`cbg-classic-<strain>`), and
     * later restocks find it under that name. */
    const subHandle = ctx.subcategoryHandles[row.tier]
    const scopedHandle = subHandle && subHandle !== row.tier
      ? `${subHandle}-${strainSlug}`
      : `${ctx.enumRootHandle}-${row.tier}-${strainSlug}`
    const candidates = Array.from(new Set([handle, scopedHandle, legacyHandle]))
    const { data: found } = await query.graph({
      entity: "product",
      fields: productFields,
      filters: { handle: candidates },
    })
    const inThisSubcategory = (p: any) =>
      (p.categories ?? []).some((c: { id?: string }) => c?.id === tierCategoryId)
    const existing = candidates
      .map((h) => (found as any[]).find((p) => p.handle === h && inThisSubcategory(p)))
      .filter(Boolean) as any[]
    const createHandle = (found as any[]).some((p) => p.handle === handle) ? scopedHandle : handle

    if (existing.length > 0) {
      const variants = (existing[0] as any).variants ?? []
      const firstInventoryId = variants[0]?.inventory_items?.[0]?.inventory?.id
      if (!firstInventoryId) {
        /* This happens when the existing product's variant-to-inventory
         * link is missing — usually a half-finished prior receiving.
         * Operator can fix by: (a) deleting the orphaned product in
         * admin and re-receiving, or (b) manually relinking in Medusa
         * admin → Variant → Inventory. */
        return {
          base,
          error: `"${row.strainName}" exists in the catalog but has no inventory item linked. Delete the product (admin → Products → "${row.strainName}" → Delete) and save again. Likely cause: prior receiving for this strain crashed mid-flow and left an orphan.`,
        }
      }

      /* Restock keeps the product's EXISTING base SKU (inventory_item.sku).
       * Recomputing it from the form would bake in whatever strain type
       * the operator picked this time — Blue Skittles restocked as Hybrid
       * on 2026-09-28 got "…-hyb-…" while the product is "…-ind-…", the
       * QBO Bill created a second item under the wrong SKU, and the next
       * Indica restock's Bill failed with Duplicate Name. Falls back to
       * the computed SKU only for pre-pattern legacy slugs ("guava"),
       * which never keyed a QBO item. */
      const skuScope = {
        category: ctx.profile.parentCategoryName,
        branch: ctx.profile.qboCategoryBranch,
        subcategory: getSubcategory(ctx.profile, row.tier).medusaName,
      }
      const existingBaseSku = String(variants[0]?.inventory_items?.[0]?.inventory?.sku ?? "")
      const restockBaseSku = existingBaseSku.startsWith(`${baseSku(skuScope)}-`)
        ? existingBaseSku
        : baseSku({ ...skuScope, type: row.strainType, strain: row.strainName })

      return {
        base,
        plan: {
          kind: "restock",
          productId: existing[0].id,
          productHandle: existing[0].handle ?? handle,
          inventoryItemId: firstInventoryId,
          existingAttrsId: (existing[0] as any).product_attributes?.id,
          baseSku: restockBaseSku,
        },
      }
    }

    /* SKU collision check — generated SKUs must be unique across products.
     * Same strain at the same subcategory is a restock (handled above), so any
     * variant we find with the same proposed SKU belonging to a DIFFERENT
     * product is a real collision (e.g. "Gold Rose Runtz" abbrevs the same
     * as "Gold Rose Runner"). Fail this row with a descriptive message;
     * the operator renames the strain and re-saves. */
    /* Per-subcategory variant resolution — Pre-Rolls THC-A uses
     * 30 ct boxes while Hashholes uses 15 ct boxes. Flower's tiers
     * all share the QP/Half/LB variants via profile.variants fallback. */
    const variantDefs = getVariantsForRow(ctx.profile, row.tier)
    const skuParts = {
      category: ctx.profile.parentCategoryName,
      /* Injects "cbd"/"cbg" between cat-3 and subcat-3 for CBD/CBG
       * profiles; undefined for THC-A so existing SKUs stay identical. */
      branch: ctx.profile.qboCategoryBranch,
      subcategory: getSubcategory(ctx.profile, row.tier).medusaName,
      type: row.strainType,
      strain: row.strainName,
    }
    const proposedSkus = variantDefs.map((v) => generateSku({ ...skuParts, size: v.sizeKey }))
    const productService: any = container.resolve(Modules.PRODUCT)
    const conflicts = await productService.listProductVariants(
      { sku: proposedSkus },
      { take: 10, relations: ["product"] },
    )
    const realCollisions = (conflicts ?? []).filter((v: any) => v?.product?.handle !== createHandle)
    if (realCollisions.length > 0) {
      const desc = realCollisions
        .map((v: any) => `${v.sku} → ${v.product?.title ?? v.product?.handle ?? "unknown product"}`)
        .join("; ")
      return { base, error: `SKU collision: ${desc}. Rename strain to avoid.` }
    }

    return {
      base,
      plan: { kind: "create", createHandle, variantDefs, proposedSkus, baseSku: baseSku(skuParts) },
    }
  } catch (e: any) {
    return { base, error: e?.message ?? String(e) }
  }
}

/**
 * The attributes a restock writes. Latest-COA-wins + refresh the rest
 * from this receiving. A field the page doesn't send (undefined) keeps
 * its stored value: the Flower page sends only its own cannabinoid's %,
 * and writing null for the rest wiped D9 % on every CBD restock. A
 * field sent as null or a value is written.
 */
export function restockAttributes(row: SaveRow): Record<string, unknown> {
  return Object.fromEntries(Object.entries({
    strain_type: row.strainType,
    best_for: row.bestFor,
    effects: row.effects,
    thca_percent: row.thcaPercent,
    cbd_percent: row.cbdPercent,
    cbg_percent: row.cbgPercent,
    thcp_percent: row.thcpPercent,
    d9_percent: row.d9Percent,
    total_cannabinoids_percent: row.totalCannabinoidsPercent,
    coa_url: row.coaUrl,
    batch_id: row.batchId,
  }).filter(([, v]) => v !== undefined))
}

/* ---- Preview: what saveOneRow would do, without writing ---- */

export type RowPreview = {
  /** Pool units at the stock location now (restock) and after saving. */
  stockBefore: number | null
  stockAfter: number
  /** Landed cost per pool unit stored on the inventory item now (restock). */
  landedBefore: number | null
  /** Create: one entry per variant the product gets. */
  variants?: Array<{ label: string; sku: string; price: number | null }>
  /** Restock: stored attributes this save changes. */
  attributeChanges?: Array<{ field: string; from: unknown; to: unknown }>
}

const sameValue = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/**
 * Read-only. Turns a passed checkRow into what the save would change:
 * stock and landed cost before → after, the attributes a restock
 * overwrites, or the variants, SKUs and prices a new product gets.
 */
export async function previewRow(
  container: any,
  row: SaveRow,
  check: RowCheck,
  ctx: SaveContext,
): Promise<RowPreview> {
  const plan = check.plan!
  const added = check.base.qtyQps
  if (plan.kind === "create") {
    const prices = check.base.sellPrices ?? {}
    return {
      stockBefore: null,
      stockAfter: added,
      landedBefore: null,
      variants: plan.variantDefs.map((v, i) => ({
        label: v.label,
        sku: plan.proposedSkus[i],
        price: prices[v.sizeKey] ?? null,
      })),
    }
  }
  const inventoryService: any = container.resolve(Modules.INVENTORY)
  const [[level], [item]] = await Promise.all([
    inventoryService.listInventoryLevels({
      inventory_item_id: plan.inventoryItemId,
      location_id: ctx.stockLocationId,
    }),
    inventoryService.listInventoryItems({ id: plan.inventoryItemId }, { select: ["id", "metadata"] }),
  ])
  const stockBefore = Number(level?.stocked_quantity ?? 0)
  const landed = Number(item?.metadata?.landed_per_qp)
  let stored: Record<string, unknown> = {}
  if (plan.existingAttrsId) {
    const mbsAttrs: any = container.resolve(MBS_ATTRIBUTES_MODULE)
    stored = await mbsAttrs.retrieveProductAttributes(plan.existingAttrsId)
  }
  const attributeChanges = Object.entries(restockAttributes(row))
    .filter(([field, to]) => !sameValue(stored[field], to))
    .map(([field, to]) => ({ field, from: stored[field] ?? null, to }))
  return {
    stockBefore,
    stockAfter: stockBefore + added,
    landedBefore: Number.isFinite(landed) ? landed : null,
    attributeChanges,
  }
}

/* ---- Per-row save: create-or-restock ---- */

export async function saveOneRow(
  container: any,
  row: SaveRow,
  ctx: SaveContext,
): Promise<SaveRowResult> {
  /* Checked again here even after the route's up-front pass: the
   * catalog can change between the two (another save, an admin edit). */
  const { base: baseResult, plan, error } = await checkRow(container, row, ctx)
  if (!plan) return { ...baseResult, error }
  const totalQps = baseResult.qtyQps
  const landedPerQp = baseResult.landedPerQp
  /* Build a per-variant price map for the create path that supports
   * non-flower variant keys ("30pk" for pre-rolls). */
  const tp = baseResult.sellPrices ?? {}

  /* Brand first, before anything is written: a brand that can't be found
   * or created fails the row cleanly. */
  let brandId: string | null = null
  const brandName = ctx.profile.fields.brand ? row.brand?.trim() : ""
  if (brandName) {
    try {
      brandId = await brandCollectionId(container, ctx, brandName)
    } catch (e: any) {
      return { ...baseResult, error: `"${row.strainName}" — couldn't find or create the brand "${brandName}": ${e?.message ?? e}` }
    }
  }

  try {
    const link = container.resolve(ContainerRegistrationKeys.LINK)
    const inventoryService: any = container.resolve(Modules.INVENTORY)
    const mbsAttrs: any = container.resolve(MBS_ATTRIBUTES_MODULE)

    if (plan.kind === "restock") {
      /* ---------- RESTOCK PATH ---------- */
      const { productId, inventoryItemId: firstInventoryId } = plan

      /* Increment the pool by adding to the existing level. We list
       * the current level for our location, then update its
       * stocked_quantity. */
      const [level] = await inventoryService.listInventoryLevels({
        inventory_item_id: firstInventoryId,
        location_id: ctx.stockLocationId,
      })
      try {
        if (level) {
          /* Medusa's updateInventoryLevels_ identifies the level by
           * (inventory_item_id, location_id), NOT by id. Passing
           * { id, stocked_quantity } silently produces "Item undefined
           * is not stocked at location undefined" because Medusa's
           * internal map(...) pulls undefined for both fields.
           * Audited 2026-06-13 against inventory-module.js:201. */
          await inventoryService.updateInventoryLevels([{
            inventory_item_id: firstInventoryId,
            location_id: ctx.stockLocationId,
            stocked_quantity: (level.stocked_quantity ?? 0) + totalQps,
          }])
        } else {
          await inventoryService.createInventoryLevels([{
            inventory_item_id: firstInventoryId,
            location_id: ctx.stockLocationId,
            stocked_quantity: totalQps,
          }])
        }
      } catch (e: any) {
        return {
          ...baseResult,
          error: `Restock failed at the inventory step for "${row.strainName}": ${e?.message ?? e}. inventory_item_id=${firstInventoryId} location_id=${ctx.stockLocationId}.`,
        }
      }

      const existingAttrsId = plan.existingAttrsId
      const attrPayload = restockAttributes(row)
      if (existingAttrsId) {
        await mbsAttrs.updateProductAttributes({ id: existingAttrsId, ...attrPayload })
      } else {
        const newAttrs = await mbsAttrs.createProductAttributes(attrPayload)
        await link.create({
          [Modules.PRODUCT]: { product_id: productId },
          [MBS_ATTRIBUTES_MODULE]: { product_attributes_id: newAttrs.id },
        })
      }

      /* Update inventory item metadata with latest landed cost. Free
       * stock ($0) keeps the cost already there: it's the basis for
       * Owner prices and the next bill. */
      if (landedPerQp > 0) try {
        await inventoryService.updateInventoryItems([{
          id: firstInventoryId,
          metadata: { landed_per_qp: String(landedPerQp.toFixed(4)) },
        }])
      } catch { /* metadata write isn't critical for restock */ }

      /* A restock sets the brand only on a product that has none, so a
       * brand chosen in admin isn't overwritten by an invoice's spelling. */
      if (brandId) try {
        const productModule: any = container.resolve(Modules.PRODUCT)
        const current = await productModule.retrieveProduct(productId, { select: ["id", "collection_id"] })
        if (!current?.collection_id) await productModule.updateProducts(productId, { collection_id: brandId })
      } catch { /* the stock is in; the brand can be set in admin */ }

      return {
        ...baseResult,
        action: "restocked",
        productId,
        productHandle: plan.productHandle,
        inventoryItemId: firstInventoryId,
        baseSku: plan.baseSku,
      }
    }

    /* ---------- CREATE PATH ---------- */
    const { createHandle, variantDefs, proposedSkus } = plan

    /* 1. Create the shared inventory item first so we can pass its
     *    id into all 3 variants via inventory_items[] in one workflow
     *    call. Inventory item SKU MUST be globally unique across the
     *    whole catalog — using bare strainSlug collides with the same
     *    strain in any other profile (pre-roll Candy Runtz blocking
     *    flower Candy Runtz). Use baseSku() — the canonical
     *    cat-subcat-type-strain pattern (e.g. `flo-cla-hyb-can-run`).
     *    Mirrors QBO Item SKU; collision-free across categories AND
     *    tiers AND strain types. */
    const created = await inventoryService.createInventoryItems({
      sku: plan.baseSku,
      requires_shipping: true,
      title: row.strainName,
      metadata: { landed_per_qp: String(landedPerQp.toFixed(4)) },
    })
    const inventoryItemId = (Array.isArray(created) ? created[0] : created)?.id
    /* Defensive — if Medusa's response shape drifts or a transient
     * race returns an empty result, every subsequent step (variants,
     * stock level, workflow link) silently propagates undefined and
     * the operator gets the cryptic "Item undefined is not stocked at
     * location undefined" error. Fail loudly with actionable context. */
    if (!inventoryItemId) {
      return {
        ...baseResult,
        error: `"${row.strainName}" — createInventoryItems returned no id (response shape: ${JSON.stringify(created)?.slice(0, 200)}). This is usually a transient Medusa race; re-save the row.`,
      }
    }

    /* 2. Build variants on the shared inventory item — one per variant
     *    def in the profile. SKUs already computed above; reuse by idx.
     *
     *    Shipping model: variant.weight holds the per-variant shipping
     *    rate in CENTS (integer-safe, read directly from the cart
     *    context by the fulfillment provider's calculatePrice). When
     *    shipping_rates settings aren't configured for this (tier,
     *    size), leave variant.weight undefined — checkout will hard-
     *    fail with a clear "Missing shipping rate" error until an
     *    operator fills via MBS Settings → Shipping Rates → Apply.
     *
     *    Net flower content (for storefront per-gram pricing) lives
     *    on metadata.net_grams — independent of the shipping rate. */
    const variants = variantDefs.map((v, idx) => {
      const shippingDollars = rateForProfile(ctx.shippingRates, ctx.profile, row.tier, v.sizeKey)
      const shippingCents = shippingDollars != null ? Math.round(shippingDollars * 100) : null
      return ({
      title: v.label,
      sku: proposedSkus[idx],
      options: { Size: v.label },
      prices: [{ amount: tp[v.sizeKey] ?? 0, currency_code: "usd" }],
      manage_inventory: true,
      /* Shipping rate in cents (provider divides by 100). */
      ...(shippingCents != null ? { weight: shippingCents } : {}),
      /* UPC → native Medusa variant.barcode field. Only set when the
       * profile enables UPC (pre-rolls today; flower leaves it null). */
      ...(ctx.profile.fields.upc && row.upc ? { barcode: row.upc } : {}),
      metadata: {
        tier_linked: true,
        tier_key: row.tier,
        size_key: v.sizeKey,
        /* Which category profile received it, and how many stock units
         * one receiving unit is (4 QPs per lb). The QBO order push reads
         * input_to_pool instead of inferring it from the largest
         * variant, which is wrong when a category is received in a unit
         * bigger than anything it sells. */
        profile_key: ctx.profile.key,
        input_to_pool: ctx.profile.inputToPoolMultiplier,
        /* Per-unit / margin-calc canonical override. Storefront's
         * src/lib/per-unit.ts hits these first (path #1) before
         * falling through to weight or label regex. For pre-rolls
         * and any future category that sets them on the profile,
         * write through. */
        ...(v.unitLabel ? { unit_label: v.unitLabel } : {}),
        ...(v.unitsPerVariant ? { units_per_variant: v.unitsPerVariant } : {}),
        /* Net flower content (grams). Source of truth for storefront's
         * per-gram pricing display. */
        ...(v.grams !== undefined ? { net_grams: v.grams } : {}),
        /* Operator-friendly mirror of variant.weight's cents value
         * as whole dollars — visible in admin → Variant → Metadata. */
        ...(shippingDollars !== null ? { shipping_rate_usd: shippingDollars! } : {}),
      },
      inventory_items: [{
        inventory_item_id: inventoryItemId,
        required_quantity: v.multiplier,
      }],
      })
    })

    /* 3. Create the product with the variants in one workflow. */
    let productId: string
    try {
      const { result: productResult } = await createProductsWorkflow(container).run({
        input: {
          products: [{
            title: row.strainName,
            handle: createHandle,
            status: ProductStatus.PUBLISHED,
            category_ids: [ctx.subcategoryIds[row.tier]],
            ...(brandId ? { collection_id: brandId } : {}),
            options: [{ title: "Size", values: variantDefs.map((v) => v.label) }],
            variants,
            sales_channels: [{ id: ctx.salesChannelId }],
          }],
        },
      })
      productId = productResult[0].id
    } catch (e: any) {
      /* Most common failures here:
       *   - "Item undefined is not stocked at location undefined" →
       *     inventoryItemId was undefined (handled above) OR the
       *     workflow's internal link step couldn't find the location.
       *   - duplicate handle conflict → catalog has a different product
       *     with this slug. */
      return {
        ...baseResult,
        error: `"${row.strainName}" — createProductsWorkflow failed: ${e?.message ?? e}. inventory_item_id=${inventoryItemId}, location_id=${ctx.stockLocationId}, handle=${createHandle}.`,
      }
    }

    /* 4. Set initial pool stock at the location. createInventoryItems
     *    doesn't seed levels — we have to do it explicitly. */
    try {
      await inventoryService.createInventoryLevels([{
        inventory_item_id: inventoryItemId,
        location_id: ctx.stockLocationId,
        stocked_quantity: totalQps,
      }])
    } catch (e: any) {
      return {
        ...baseResult,
        error: `"${row.strainName}" — product was created but seeding initial stock failed: ${e?.message ?? e}. inventory_item_id=${inventoryItemId}, location_id=${ctx.stockLocationId}, qty=${totalQps}. Product exists in catalog — delete it and retry.`,
      }
    }

    /* 5. Write attributes via the mbs-attributes module + link. */
    const attrs = await mbsAttrs.createProductAttributes({
      strain_type: row.strainType,
      best_for: row.bestFor,
      effects: row.effects,
      thca_percent: row.thcaPercent,
      cbd_percent: row.cbdPercent ?? null,
      cbg_percent: row.cbgPercent ?? null,
      thcp_percent: row.thcpPercent ?? null,
      d9_percent: row.d9Percent ?? null,
      total_cannabinoids_percent: row.totalCannabinoidsPercent,
      coa_url: row.coaUrl,
      batch_id: row.batchId ?? null,
    })
    await link.create({
      [Modules.PRODUCT]: { product_id: productId },
      [MBS_ATTRIBUTES_MODULE]: { product_attributes_id: attrs.id },
    })

    /* 6. Link product → default shipping profile. Without this,
     * cart.complete() throws "shipping profiles not satisfied" at
     * checkout. createProductsWorkflow doesn't auto-link this. */
    try {
      await link.create({
        [Modules.PRODUCT]: { product_id: productId },
        [Modules.FULFILLMENT]: { shipping_profile_id: ctx.shippingProfileId },
      })
    } catch (e: any) {
      /* Non-fatal — operator can run pnpm link:shipping-profile to
       * backfill if this happens. Log but don't fail the row. */
      console.warn(`[receiving:save] shipping profile link failed for ${row.strainName}: ${e?.message}`)
    }

    return {
      ...baseResult,
      action: "created",
      productId,
      productHandle: createHandle,
      inventoryItemId,
      baseSku: plan.baseSku,
    }
  } catch (e: any) {
    return { ...baseResult, error: e?.message ?? String(e) }
  }
}

/* Helper: shipping spread across input units (lb for flower, box for
 * pre-roll). Kept name `computeShipPerLb` for backward-compat with the
 * save route; semantically it's now "ship per input unit." */
export function computeShipPerLb(rows: { quantity: number }[], shippingTotal: number): number {
  const total = rows.reduce((s, r) => s + (r.quantity || 0), 0)
  if (total <= 0) return 0
  return shippingTotal / total
}
