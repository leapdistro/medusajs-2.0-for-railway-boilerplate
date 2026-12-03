/**
 * Receiving profiles — the data shape that lets one orchestrator handle
 * multiple product categories (Flower, Pre-Rolls, ... eventually Drinks /
 * Edibles / Accessories). Each profile declares:
 *
 *   - Which Medusa category the products land under (top-level + sub)
 *   - The variant axes (size key, display label, pool-unit multiplier,
 *     optional weight)
 *   - Which review-grid fields are required (strain type? COA? cannabinoids?)
 *   - The pricing model (tier price list vs flat per-variant)
 *
 * Slice R1 of the receiving generalization (2026-05-14): introduce the
 * abstraction. Slice R2 refactors receiving-save.ts to read from it.
 * Slice R3+ wires the receiving Upload page to a category selector and
 * adds the Pre-Roll review/save path.
 *
 * Why a config-driven shape instead of a class hierarchy: the per-
 * category surface is small (~10 fields) and largely declarative. A
 * config keeps the diff focused when adding the next category.
 */

/** Built-in keys: "flower" (THC-A), "flower-cbd", "flower-cbg",
 *  "flower-thc-p", "pre-roll". Operator-added categories bring their own
 *  key from MBS Settings → Categories (lib/profile-store.ts), so this is
 *  an open string. */
export type ProfileKey = string

/** The cannabinoids receiving can record a % for. Each has its own
 *  product attribute (cbd_percent, cbg_percent, thca_percent,
 *  thcp_percent, d9_percent), so this list follows those columns. */
export const PRIMARY_CANNABINOIDS = ["CBD", "CBG", "THC-A", "THC-P", "D9"] as const
export type PrimaryCannabinoid = (typeof PRIMARY_CANNABINOIDS)[number]

/** A cannabinoid recorded next to the main one, e.g. D9 % on CBD flower. */
export type OtherCannabinoid = { cannabinoid: PrimaryCannabinoid; required: boolean }

/** A variant axis value (one row in the review grid maps to N variants per profile). */
export type VariantDef = {
  /** Stable identifier — also the size suffix on the variant SKU (qp/half/lb/30pk/...). */
  sizeKey: string
  /** Display label shown in admin + storefront variant picker ("QP", "½", "30 ct Box"). */
  label: string
  /** required_quantity on the variant→inventory_item link. Pool consumption per variant unit.
   *  Flower QP=1 / Half=2 / LB=4; Pre-Rolls 30 ct Box=1 (one variant = one box). */
  multiplier: number
  /** Variant weight in grams. Drives margin calc + ShipStation. Undefined when not applicable.
   *  When set, the storefront's per-unit helper derives unit_label="g" and count=grams without
   *  needing the metadata fields below. */
  grams?: number
  /** Per-unit / margin-calc fields. Stamped onto variant.metadata at receiving-save time so the
   *  storefront's per-unit helper (src/lib/per-unit.ts) hits its canonical override path
   *  (#1) instead of falling through to label regex parsing (#3). Required for pre-rolls
   *  where there's no `grams` to derive from. Skip for flower — `grams` drives it.
   *
   *  Example: { unitLabel: "pc", unitsPerVariant: 30 } for a 30-count pre-roll box. */
  unitLabel?: string
  unitsPerVariant?: number
}

/** A sub-category the operator picks per row. Resolves to a Medusa product_category by name. */
export type SubcategoryDef = {
  /** Stable lowercase key (classic/exotic/...thc-a/hashholes/...) — used for metadata + SKUs. */
  key: string
  /** Medusa product_category id. Matched before the name, so renaming the
   *  category in Medusa keeps its key, sizes and prices. */
  categoryId?: string
  /** Name of the Medusa product_category. Only used to find it when there
   *  is no categoryId (built-in profiles, lists saved before ids). */
  medusaName: string
  /** Human label in admin UI. */
  label: string
  /** Optional per-subcategory variant override. When set, overrides
   *  profile.variants for products in this subcategory. Used when
   *  subcategories diverge on packaging (e.g., Pre-Rolls THC-A is
   *  30 ct boxes while Hashholes is 15 ct boxes). When unset, falls
   *  back to profile.variants (flower's QP/Half/LB are shared across
   *  all tier subcategories). */
  variants?: VariantDef[]
}

/** Where the variant selling price comes from. */
export type PricingModel =
  /** Lookup in mbs-settings (key from profile.tierPricesSettingKey) keyed
   *  by (row.tier or subcategory key) → variant sizeKey → dollars. Same
   *  shape works for Flower (flower_tier_prices) AND Pre-Roll
   *  (pre_roll_tier_prices). */
  | "tier"
  /** Operator types a single price per row that applies to the (single) variant. */
  | "flat"

/** Which optional fields the review grid surfaces / requires. */
export type ProfileFields = {
  /** Indica / Sativa / Hybrid dropdown */
  strainType: boolean
  /** day / evening / night dropdown */
  bestFor: boolean
  /** array of effects (Chill / Energy / etc.) */
  effects: boolean
  /** THCa % + total cannabinoids % numeric inputs */
  cannabinoids: boolean
  /** COA PDF upload required for compliance */
  coaRequired: boolean
  /** UPC barcode text input — when true, receiving form shows a UPC
   *  field per row and saves to variant.barcode. PDP shows "UPC: XXXX"
   *  under product title. Pre-Rolls + any future subcat under it. */
  upc: boolean
  /** Brand text input (third-party products, 2026-11-12): saving finds
   *  the Medusa collection with the row's brand name (any case) or
   *  creates it, and puts the product in it (lib/brand.ts). The invoice
   *  reader also reads each line's brand. Off for our own products. */
  brand?: boolean
}

export type ReceivingProfile = {
  key: ProfileKey
  /** "Flower", "Pre-Rolls" — title-cased category for UI + Medusa parent category name. */
  displayName: string
  /** Medusa id of the category whose children are the sub-categories
   *  (Pre-Rolls, or Flower → CBD). When set it wins over the names
   *  below, which resolveProfileCategories then fills from Medusa. */
  categoryId?: string
  /** Top-level Medusa product_category name (parent). Must already exist in catalog. */
  parentCategoryName: string
  /** Optional: handle of an intermediate category whose *children* are the
   *  subcategory list. When unset, the receiving profile endpoint
   *  enumerates children of `parentCategoryName` directly. Set this when
   *  the parent has intermediate nodes above the subcategories — e.g.
   *  Flower splits into THC-A (intermediate) / THC-P / MOONROCKS, and
   *  the tier ladder (Classic/Exotic/Super/Snowcaps/Rapper) lives under
   *  the THC-A intermediate. Without this, unrelated Flower siblings
   *  would leak into the tier dropdown. */
  subcategoryParentHandle?: string
  /** Sub-categories the operator picks per row. Resolved to category IDs via Medusa query. */
  subcategories: SubcategoryDef[]
  /** Variant axis values. N variants get created per row, sharing one InventoryItem (pool). */
  variants: VariantDef[]
  /** Field gating for the review grid. */
  fields: ProfileFields
  pricingModel: PricingModel
  /** mbs-settings key holding the tier-price map for this profile.
   *  Required when pricingModel === "tier"; unused otherwise. Both
   *  flower_tier_prices and pre_roll_tier_prices share the same outer
   *  shape ({ tierOrSubcatKey: { sizeKey: dollars } }) so receiving-save
   *  reads them identically — it just needs to know which key. */
  tierPricesSettingKey?: string
  /** UI labels for the pool unit ("QP"/"QPs" for flower, "Box"/"Boxes" for pre-rolls). Used in
   *  receiving-history table headers + admin widgets. */
  unitLabel: { singular: string; plural: string }
  /** UI label for the operator's input quantity unit — what they type per row.
   *  Flower: "lb" (operator buys by the pound, system multiplies to QPs).
   *  Pre-rolls: "box" (1 box of input = 1 box of pool). */
  inputUnitLabel: { singular: string; plural: string }
  /** Multiplier from the operator-typed input unit → pool unit. Flower: 4
   *  (1 lb = 4 QPs). Pre-rolls: 1 (1 box = 1 box). Drives both the pool
   *  stocked-quantity write and the landed-cost-per-pool-unit math. */
  inputToPoolMultiplier: number
  /** Optional intermediate name inserted into the QBO Category chain
   *  between the parent (Flower) and the tier leaf (Classic). Split
   *  cannabinoid branches so a CBD Classic product lands under
   *  `Flower > CBD > Classic` in QBO instead of merging with THC-A's
   *  `Flower > Classic`. Undefined = no intermediate (THC-A stays
   *  `Flower > Classic` for back-compat with existing QBO Categories). */
  qboCategoryBranch?: string
  /** Retired from receiving. Kept so price applies still cover the
   *  products it already created. */
  archived?: boolean
  /** The cannabinoid the category is sold on. Sets the receiving pages'
   *  % column label, which product attribute the % saves to, and what
   *  the COA reader looks for. Only meaningful when fields.cannabinoids
   *  is on. */
  primaryCannabinoid?: PrimaryCannabinoid
  /** Cannabinoids recorded next to the main one, one column each, in
   *  this order. Required ones block saving a row until filled. */
  otherCannabinoids?: OtherCannabinoid[]
  /** Our own products on the Receive stock screen (owner, 2026-12-02:
   *  Rainbow gummies). The Brand box is hidden and no brand (collection)
   *  is ever created or set, so our products never become a "third-party
   *  brand". Only meaningful with fields.brand (Receive stock). */
  ownProducts?: boolean
  /** Received by uploading the supplier's invoice on the main Receiving
   *  page. The invoice reader reads quantities and prices in
   *  `inputUnitLabel`. Off: the category isn't offered there. */
  invoiceUpload?: boolean
  /** Customer-group and owner price tables (mbs-settings keys). Default
   *  prices stay on `tierPricesSettingKey`. Profiles naming the same key
   *  share that table; an unset level has no prices for the category.
   *  See lib/price-levels.ts. */
  priceTables?: PriceTables
  /** Bucket in the `shipping_rates` setting holding this category's
   *  per-variant shipping cost (lib/shipping-rates.ts). Profiles naming
   *  the same bucket share it. */
  shippingRatesKey?: string
}

export type PriceTables = {
  tier_2?: string
  tier_3?: string
  distro?: string
  /** Setting holding the Owner Stores markup per stock unit. */
  owner?: string
}

/* CBD and CBG flower share the THC-A flower group tables and markup. */
const FLOWER_PRICE_TABLES: PriceTables = {
  tier_2: "flower_tier_2_prices",
  tier_3: "flower_tier_3_prices",
  distro: "flower_distro_prices",
  owner: "flower_owner_markup_per_qp",
}

/* ─── Flower ─── */

export const FLOWER_PROFILE: ReceivingProfile = {
  key: "flower",
  displayName: "Flower",
  primaryCannabinoid: "THC-A",
  otherCannabinoids: [{ cannabinoid: "D9", required: true }],
  /* THC-A receiving is paused (Texas litigation). Turning invoice
   * upload back on in MBS Settings → Categories brings it back. */
  invoiceUpload: false,
  parentCategoryName: "Flower",
  /* Tier categories were reparented under an intermediate "THC-A" node
   * by seed-flower-cannabinoid-cats.ts. Enumerate children of that node
   * so unrelated Flower siblings (THC-P, MOONROCKS, …) don't leak into
   * the tier dropdown. Handle set by the seed script. */
  subcategoryParentHandle: "flower-thc-a",
  subcategories: [
    /* `medusaName` matches seed-flower-categories.ts. `snow` keeps the legacy
     * "Snowcaps" label so we don't create a duplicate category. */
    { key: "classic", medusaName: "Classic",  label: "Classic" },
    { key: "exotic",  medusaName: "Exotic",   label: "Exotic" },
    { key: "super",   medusaName: "Super",    label: "Super" },
    { key: "snow",    medusaName: "Snowcaps", label: "Snowcaps" },
    { key: "rapper",  medusaName: "Rapper",   label: "Rapper" },
  ],
  variants: [
    /* Pool counts in QPs. 1 lb = 4 QPs ≈ 454g. Variants share the
     * inventory item via required_quantity. */
    { sizeKey: "qp",   label: "QP", multiplier: 1, grams: 113 },
    { sizeKey: "half", label: "½",  multiplier: 2, grams: 227 },
    { sizeKey: "lb",   label: "LB", multiplier: 4, grams: 454 },
  ],
  fields: {
    strainType: true,
    bestFor: true,
    effects: true,
    cannabinoids: true,
    coaRequired: true,
    upc: false,
  },
  pricingModel: "tier",
  tierPricesSettingKey: "flower_tier_prices",
  unitLabel: { singular: "QP", plural: "QPs" },
  inputUnitLabel: { singular: "lb", plural: "lbs" },
  inputToPoolMultiplier: 4,
  priceTables: FLOWER_PRICE_TABLES,
  shippingRatesKey: "flower",
}

/* ─── Pre-Rolls ─── */

export const PREROLL_PROFILE: ReceivingProfile = {
  key: "pre-roll",
  displayName: "Pre-Rolls",
  primaryCannabinoid: "CBD",
  otherCannabinoids: [{ cannabinoid: "D9", required: true }, { cannabinoid: "THC-A", required: false }],
  /* Received on its own manual-entry page. */
  invoiceUpload: false,
  parentCategoryName: "Pre-Rolls",
  subcategories: [
    /* Per-subcategory variants: CBD boxes hold 30 individual pre-rolls;
     * Hashholes boxes hold 15 tubes (2 hashholes per tube). Pool counts
     * in BOXES for both — operator orders + sells boxes, multiplier=1.
     *
     * CBD replaced THC-A on 2026-10-15 when the operator renamed the
     * Medusa category. The old entry pointed at a category that no
     * longer exists, which made every pre-roll receiving save throw. */
    {
      key: "cbd",
      medusaName: "CBD",
      label: "CBD",
      variants: [{
        sizeKey: "30pk",
        label: "30 ct Box",
        multiplier: 1,
        /* Margin calc / per-unit math: 30 pre-rolls per box. */
        unitLabel: "pc",
        unitsPerVariant: 30,
      }],
    },
    {
      key: "hashholes",
      medusaName: "Hashholes",
      label: "Hashholes",
      variants: [{
        sizeKey: "15pk",
        label: "15 ct Box",
        multiplier: 1,
        /* Margin calc / per-unit math: 15 hashholes per box (label
         * "15 ct" mirrors the count). */
        unitLabel: "pc",
        unitsPerVariant: 15,
      }],
    },
  ],
  /* Empty fallback — every Pre-Roll subcategory must declare its own
   * variants. Receiving-save will throw if it tries to use this. */
  variants: [],
  fields: {
    strainType: true,
    bestFor: true,
    effects: true,
    cannabinoids: true,
    coaRequired: true,
    /* Pre-Rolls (and future subcategories under it) get a UPC field
     * on the receiving form + UPC display on the storefront PDP. */
    upc: true,
  },
  /* Tier-driven from mbs-settings pre_roll_tier_prices. Operator
   * still types LANDED COST per row (the unitPrice column drives
   * the QBO Bill + COGS); selling prices are auto-filled by tier
   * lookup keyed by subcategory key + variant sizeKey. Operator can
   * still override per-variant in Medusa admin after save. */
  pricingModel: "tier",
  tierPricesSettingKey: "pre_roll_tier_prices",
  unitLabel: { singular: "Box", plural: "Boxes" },
  inputUnitLabel: { singular: "box", plural: "boxes" },
  inputToPoolMultiplier: 1,
  priceTables: {
    tier_2: "preroll_tier_2_prices",
    tier_3: "preroll_tier_3_prices",
    distro: "preroll_distro_prices",
    owner: "preroll_owner_markup_per_box",
  },
  shippingRatesKey: "preroll",
}

/* ─── Flower — THC-P ─── */

/* THC-P is a case-pack flower product: retail-ready 8-jar box, 3.5g per
 * jar. Categorized under Flower > THC-P (not Pre-Rolls). No tier ladder
 * — only one price cell per pricing mode (default + distro).
 * Sold case-only (buyer's minimum order = 1 box = 8 jars). */
export const FLOWER_THCP_PROFILE: ReceivingProfile = {
  key: "flower-thc-p",
  displayName: "Flower — THC-P",
  primaryCannabinoid: "THC-P",
  otherCannabinoids: [{ cannabinoid: "D9", required: true }],
  invoiceUpload: false,
  parentCategoryName: "Flower",
  subcategories: [
    /* Single subcategory. Every row lands under Flower > THC-P. */
    { key: "thc-p", medusaName: "THC-P", label: "THC-P" },
  ],
  variants: [
    /* One variant: 8-jar retail box. 8 × 3.5g = 28g cannabis weight per
     * box. grams=28 drives per-gram price display on the storefront
     * (matches Flower). Sold case-only — no per-jar variant. */
    { sizeKey: "8pk", label: "8-jar Box (28g)", multiplier: 1, grams: 28 },
  ],
  fields: {
    strainType: true,
    bestFor: true,
    effects: true,
    cannabinoids: true,
    coaRequired: true,
    /* Retail-ready packaged product — UPC barcode expected. */
    upc: true,
  },
  /* Reuses the "tier" pricing shape: settings key holds a nested lookup
   * (subcatKey → sizeKey → dollars). For THC-P there's one subcatKey
   * ("thc-p") and one sizeKey ("8pk"). Not semantically a tier ladder;
   * the shape just fits receiving-save's existing lookup path. */
  pricingModel: "tier",
  tierPricesSettingKey: "thcp_flower_prices",
  unitLabel: { singular: "Box", plural: "Boxes" },
  inputUnitLabel: { singular: "box", plural: "boxes" },
  inputToPoolMultiplier: 1,
  /* Category retired 2026-08; kept so its products stay priced. */
  archived: true,
  shippingRatesKey: "thcp_flower",
}

/* ─── Flower — CBD ─── */

/* Mirrors FLOWER_PROFILE structure — CBD carries the same 5-tier ladder
 * (Classic → Rapper) and identical variant axes (QP / Half / LB). What
 * differs vs THC-A: (a) subcategoryParentHandle points at flower-cbd,
 * (b) subcategory keys carry the cbd- prefix so the storefront's
 * medusa-adapter branch detection resolves correctly. Pricing uses the
 * same flower_tier_prices table ("CBD Flower Prices" tab). */
export const FLOWER_CBD_PROFILE: ReceivingProfile = {
  key: "flower-cbd",
  displayName: "Flower — CBD",
  primaryCannabinoid: "CBD",
  otherCannabinoids: [{ cannabinoid: "D9", required: true }],
  invoiceUpload: true,
  parentCategoryName: "Flower",
  subcategoryParentHandle: "flower-cbd",
  qboCategoryBranch: "CBD",
  subcategories: [
    /* Bare tier keys so the tier-price lookup (ctx.tierPrices[row.tier])
     * hits the same shape used by THC-A's flower_tier_prices — CBD's
     * flower_cbd_prices is keyed { classic, exotic, super, snow, rapper }.
     * The subcategory NAMES are still "Classic"/"Exotic"/… (Medusa
     * allows duplicate names; handles are the globally-unique piece,
     * and CBD tier handles are cbd-classic / cbd-exotic / … per the
     * seed). The (name === "Classic" AND parent === flower-cbd) join
     * in buildSaveContext scopes the resolution to CBD's tier tree. */
    { key: "classic",  medusaName: "Classic",  label: "Classic" },
    { key: "exotic",   medusaName: "Exotic",   label: "Exotic" },
    { key: "super",    medusaName: "Super",    label: "Super" },
    { key: "snow",     medusaName: "Snowcaps", label: "Snowcaps" },
    { key: "rapper",   medusaName: "Rapper",   label: "Rapper" },
  ],
  variants: [
    { sizeKey: "qp",   label: "QP", multiplier: 1, grams: 113 },
    { sizeKey: "half", label: "½",  multiplier: 2, grams: 227 },
    { sizeKey: "lb",   label: "LB", multiplier: 4, grams: 454 },
  ],
  fields: {
    strainType: true,
    bestFor: true,
    effects: true,
    cannabinoids: true,
    coaRequired: true,
    upc: false,
  },
  pricingModel: "tier",
  /* "CBD Flower Prices" tab (flower_tier_prices) — the table CBD products
   * are actually priced from (Classic LB $750). The old flower_cbd_prices
   * table drifted ($700) and is no longer edited anywhere. */
  tierPricesSettingKey: "flower_tier_prices",
  unitLabel: { singular: "QP", plural: "QPs" },
  inputUnitLabel: { singular: "lb", plural: "lbs" },
  inputToPoolMultiplier: 4,
  priceTables: FLOWER_PRICE_TABLES,
  shippingRatesKey: "flower",
}

/* ─── Flower — CBG ─── */

export const FLOWER_CBG_PROFILE: ReceivingProfile = {
  key: "flower-cbg",
  displayName: "Flower — CBG",
  primaryCannabinoid: "CBG",
  otherCannabinoids: [{ cannabinoid: "D9", required: true }],
  invoiceUpload: true,
  parentCategoryName: "Flower",
  subcategoryParentHandle: "flower-cbg",
  qboCategoryBranch: "CBG",
  subcategories: [
    /* Bare tier keys — see FLOWER_CBD_PROFILE.subcategories comment. */
    { key: "classic",  medusaName: "Classic",  label: "Classic" },
    { key: "exotic",   medusaName: "Exotic",   label: "Exotic" },
    { key: "super",    medusaName: "Super",    label: "Super" },
    { key: "snow",     medusaName: "Snowcaps", label: "Snowcaps" },
    { key: "rapper",   medusaName: "Rapper",   label: "Rapper" },
  ],
  variants: [
    { sizeKey: "qp",   label: "QP", multiplier: 1, grams: 113 },
    { sizeKey: "half", label: "½",  multiplier: 2, grams: 227 },
    { sizeKey: "lb",   label: "LB", multiplier: 4, grams: 454 },
  ],
  fields: {
    strainType: true,
    bestFor: true,
    effects: true,
    cannabinoids: true,
    coaRequired: true,
    upc: false,
  },
  pricingModel: "tier",
  tierPricesSettingKey: "flower_cbg_prices",
  unitLabel: { singular: "QP", plural: "QPs" },
  inputUnitLabel: { singular: "lb", plural: "lbs" },
  inputToPoolMultiplier: 4,
  priceTables: FLOWER_PRICE_TABLES,
  shippingRatesKey: "flower",
}

/* ─── Registry ─── */

/** Built-in profiles. Used as-is until MBS Settings → Categories is first
 *  saved; from then on the `category_profiles` setting is authoritative
 *  (lib/profile-store.ts). */
export const PROFILES: Record<ProfileKey, ReceivingProfile> = {
  flower: FLOWER_PROFILE,
  "flower-cbd": FLOWER_CBD_PROFILE,
  "flower-cbg": FLOWER_CBG_PROFILE,
  "flower-thc-p": FLOWER_THCP_PROFILE,
  "pre-roll": PREROLL_PROFILE,
}

export function getProfile(key: ProfileKey): ReceivingProfile {
  const p = PROFILES[key]
  if (!p) throw new Error(`Unknown receiving profile: ${key}`)
  return p
}

/** Find the SubcategoryDef whose key matches; throws if not found. */
export function getSubcategory(profile: ReceivingProfile, key: string): SubcategoryDef {
  const sub = profile.subcategories.find((s) => s.key === key)
  if (!sub) {
    throw new Error(`Subcategory "${key}" not configured on profile "${profile.key}"`)
  }
  return sub
}

/** Find a variant def by sizeKey; throws if not found. */
export function getVariantDef(profile: ReceivingProfile, sizeKey: string): VariantDef {
  const v = profile.variants.find((vd) => vd.sizeKey === sizeKey)
  if (!v) throw new Error(`Variant "${sizeKey}" not configured on profile "${profile.key}"`)
  return v
}

/** Resolve the active variants for a row: subcategory override (if any)
 *  takes precedence over profile.variants. Throws if neither is set. */
export function getVariantsForRow(
  profile: ReceivingProfile,
  subcategoryKey: string,
): VariantDef[] {
  const sub = getSubcategory(profile, subcategoryKey)
  const variants = sub.variants && sub.variants.length > 0 ? sub.variants : profile.variants
  if (variants.length === 0) {
    throw new Error(
      `No variants configured for "${profile.key}" subcategory "${subcategoryKey}". Set on the subcategory or profile.`,
    )
  }
  return variants
}
