import { ContainerRegistrationKeys, QueryContext } from "@medusajs/framework/utils"
import { MBS_SETTINGS_MODULE } from "../../modules/mbs-settings"
import { loadCategoryTree, type CategoryTree } from "../category-tree"
import { storeBrand } from "../brand"
import { cachedCatalog, catalogFingerprint, currentStock, type Level } from "../catalog-cache"
import { buildPairStats, DAY_MS, isDue, rhythmOf, shortDate, type OrderRow, type PairStats } from "./signals"

/**
 * "Ideas for your store" on the cart page (owner, 2026-12-16). Three tabs,
 * each only when it has something to show:
 *  - Restock: products this store reorders on a rhythm that are due.
 *  - Pairs well: products other stores (5+) buy with what's in the cart,
 *    else with its product line; plus at most one category the store has
 *    never bought ("TRY").
 *  - New in: products received since the store's last order, in the
 *    categories it buys.
 * Every idea is published, in stock, not in the cart, and priced at the
 * buyer's own price. Settings: MBS Settings → Cart ideas (`cart_ideas`).
 */

export const SETTINGS_KEY = "cart_ideas"
export type IdeaTab = "restock" | "pairs" | "fresh"

export type CartIdeasSettings = {
  enabled: boolean
  tabs: Record<IdeaTab, boolean>
  perTab: number
  excludeProductIds: string[]
  excludeCategoryIds: string[]
}

export const DEFAULT_SETTINGS: CartIdeasSettings = {
  enabled: true,
  tabs: { restock: true, pairs: true, fresh: true },
  perTab: 3,
  excludeProductIds: [],
  excludeCategoryIds: [],
}

export function readSettings(raw: any): CartIdeasSettings {
  const v = raw && typeof raw === "object" ? raw : {}
  const ids = (x: any) => (Array.isArray(x) ? x.filter((s) => typeof s === "string" && s).slice(0, 500) : [])
  const per = Math.round(Number(v.perTab))
  return {
    enabled: v.enabled !== false,
    tabs: {
      restock: v.tabs?.restock !== false,
      pairs: v.tabs?.pairs !== false,
      fresh: v.tabs?.fresh !== false,
    },
    perTab: Number.isFinite(per) ? Math.min(5, Math.max(1, per)) : 3,
    excludeProductIds: ids(v.excludeProductIds),
    excludeCategoryIds: ids(v.excludeCategoryIds),
  }
}

export type Idea = {
  tab: IdeaTab
  productId: string
  name: string
  href: string
  image: string | null
  /** Category accent (e.g. "tier-exotic") for the tint, or null. */
  accent: string | null
  brand: { name: string; shades: { swatch: string; surface: string; edge: string } | null } | null
  variantId: string
  size: string
  price: number
  why: string
  tag: "PAIR" | "TRY" | "NEW" | null
  /** Restock only: % into the store's usual reorder gap. */
  ring: number | null
}

export type CartIdeas = {
  firstName: string | null
  tabs: Array<{ key: IdeaTab; label: string; ideas: Idea[] }>
  freshTotal: number
}

const TAB_LABELS: Record<IdeaTab, string> = { restock: "Restock", pairs: "Pairs well", fresh: "New in" }
const meta = (c: any) => (c?.metadata ?? {}) as Record<string, unknown>

/* ───────────── The catalog the ideas choose from (cached) ───────────── */

async function buildIdeasCatalog(scope: any): Promise<any[]> {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "product",
    fields: [
      "id", "title", "handle", "thumbnail", "created_at",
      "categories.id", "categories.handle",
      "collection.handle", "collection.title", "collection.metadata",
      "variants.id", "variants.title", "variants.manage_inventory", "variants.variant_rank",
      "variants.inventory_items.required_quantity", "variants.inventory_items.inventory_item_id",
    ],
    filters: { status: "published" },
    pagination: { take: 5000, order: { created_at: "DESC" } },
  })
  return (data ?? []) as any[]
}

function available(v: any, levels: Map<string, Level[]>): number {
  if (v?.manage_inventory === false) return Infinity
  const links = (v?.inventory_items ?? []) as any[]
  if (!links.length) return 0
  let min = Infinity
  for (const l of links) {
    const req = Number(l?.required_quantity) || 1
    const qty = (levels.get(l?.inventory_item_id) ?? []).reduce((s, lv) => s + (Number(lv.stocked_quantity) || 0) - (Number(lv.reserved_quantity) || 0), 0)
    min = Math.min(min, Math.floor(qty / req))
  }
  return min
}

/* ───────────── Orders → pair stats (rebuilt nightly, kept in memory) ───────────── */

const PAIR_WINDOW_DAYS = 365
const PAIR_MAX_AGE_MS = 26 * 60 * 60 * 1000
let pairCache: { stats: PairStats } | null = null
let pairPending: Promise<PairStats> | null = null

function toRows(orders: any[]): OrderRow[] {
  return orders
    .filter((o) => o?.customer_id && o.status !== "canceled" && o.status !== "draft" && !o.canceled_at)
    .map((o) => ({
      id: o.id,
      customerId: o.customer_id,
      at: new Date(o.created_at).getTime(),
      lines: ((o.items ?? []) as any[])
        .filter((i) => i?.product_id && Number(i?.unit_price ?? 1) > 0)
        .map((i) => ({ productId: i.product_id, variantId: i.variant_id ?? null, quantity: Number(i.quantity) || 0 })),
    }))
    .filter((o) => o.lines.length)
}

/** The product line of a product: its deepest category. */
function lineOfFactory(tree: CategoryTree, catalog: Map<string, any>) {
  return (productId: string) => {
    const p = catalog.get(productId)
    let best: string | null = null
    let depth = 0
    for (const c of (p?.categories ?? []) as any[]) {
      const d = tree.pathOf(c.id).length
      if (d > depth) { depth = d; best = c.id }
    }
    return best
  }
}

export async function rebuildPairStats(scope: any): Promise<PairStats> {
  if (pairPending) return pairPending
  pairPending = (async () => {
    const started = Date.now()
    const query = scope.resolve(ContainerRegistrationKeys.QUERY)
    const since = new Date(Date.now() - PAIR_WINDOW_DAYS * DAY_MS)
    const [{ data }, tree, products] = await Promise.all([
      query.graph({
        entity: "order",
        fields: ["id", "customer_id", "created_at", "status", "canceled_at", "items.product_id", "items.variant_id", "items.quantity", "items.unit_price"],
        filters: { created_at: { $gte: since.toISOString() } },
        pagination: { take: 50000 },
      }),
      loadCategoryTree(query),
      ideasCatalog(scope),
    ])
    const catalog = new Map(products.map((p) => [p.id, p]))
    const stats = buildPairStats(toRows(data ?? []), lineOfFactory(tree, catalog))
    console.info(`[cart-ideas] pairings built: ${stats.storeCount} stores, ${stats.productPairs.size} products with partners, ${stats.linePairs.size} lines, ${Date.now() - started}ms`)
    pairCache = { stats }
    return stats
  })().finally(() => { pairPending = null })
  return pairPending
}

async function pairStats(scope: any): Promise<PairStats> {
  if (pairCache && Date.now() - pairCache.stats.builtAt < PAIR_MAX_AGE_MS) return pairCache.stats
  if (pairCache) { void rebuildPairStats(scope).catch(() => {}); return pairCache.stats }
  return rebuildPairStats(scope)
}

async function ideasCatalog(scope: any): Promise<any[]> {
  return cachedCatalog("cart-ideas", await catalogFingerprint(scope), () => buildIdeasCatalog(scope), scope)
}

/* ───────────── Assembly ───────────── */

export async function cartIdeas(scope: any, customerId: string, cartId: string | null): Promise<CartIdeas | null> {
  const query = scope.resolve(ContainerRegistrationKeys.QUERY)
  const settingsService: any = scope.resolve(MBS_SETTINGS_MODULE)
  const now = Date.now()

  const [{ data: customers }, settingsRaw] = await Promise.all([
    query.graph({ entity: "customer", fields: ["id", "first_name", "groups.id", "groups.name"], filters: { id: customerId } }),
    settingsService.getSetting(SETTINGS_KEY).catch(() => null),
  ])
  const customer = (customers as any[])[0]
  const groups = ((customer?.groups ?? []) as any[])
  if (!customer || !groups.some((g) => g?.name === "approved")) return null
  const settings = readSettings(settingsRaw)
  const firstName = typeof customer.first_name === "string" && customer.first_name.trim() ? customer.first_name.trim() : null
  if (!settings.enabled) return { firstName, tabs: [], freshTotal: 0 }

  const [cartRows, myOrdersRes, tree, products, levels, stats] = await Promise.all([
    cartId
      ? query.graph({ entity: "cart", fields: ["id", "customer_id", "items.product_id", "items.variant_id"], filters: { id: cartId } }).then((r: any) => r.data ?? [])
      : Promise.resolve([]),
    query.graph({
      entity: "order",
      fields: ["id", "customer_id", "created_at", "status", "canceled_at", "items.product_id", "items.variant_id", "items.quantity", "items.unit_price"],
      filters: { customer_id: customerId, created_at: { $gte: new Date(now - 2 * PAIR_WINDOW_DAYS * DAY_MS).toISOString() } },
      pagination: { take: 2000 },
    }),
    loadCategoryTree(query),
    ideasCatalog(scope),
    currentStock(scope),
    pairStats(scope),
  ])
  const cart = (cartRows as any[]).find((c) => c.customer_id === customerId)
  const inCart = new Set(((cart?.items ?? []) as any[]).map((i) => i?.product_id).filter(Boolean))
  const myOrders = toRows(myOrdersRes.data ?? [])
  const catalog = new Map(products.map((p) => [p.id, p]))
  const lineOf = lineOfFactory(tree, catalog)

  const pathOf = (p: any) => {
    let best: any[] = []
    for (const c of (p?.categories ?? []) as any[]) {
      const path = tree.pathOf(c.id)
      if (path.length > best.length) best = path
    }
    return best
  }
  const excludedCats = new Set(settings.excludeCategoryIds)
  const excludedProducts = new Set(settings.excludeProductIds)
  const usable = (p: any) =>
    !!p && !inCart.has(p.id) && !excludedProducts.has(p.id) &&
    !pathOf(p).some((c) => excludedCats.has(c.id))

  /* The size to suggest: this store's usual one, else the one most stores
   * buy, else the first in stock. */
  const myVariantCount = new Map<string, number>()
  for (const o of myOrders) for (const l of o.lines) if (l.variantId) myVariantCount.set(l.variantId, (myVariantCount.get(l.variantId) ?? 0) + 1)
  const pickVariant = (p: any) => {
    const vs = ((p.variants ?? []) as any[]).filter((v) => available(v, levels) > 0)
    if (!vs.length) return null
    return [...vs].sort((a, b) =>
      (myVariantCount.get(b.id) ?? 0) - (myVariantCount.get(a.id) ?? 0) ||
      (stats.variantStores.get(b.id) ?? 0) - (stats.variantStores.get(a.id) ?? 0) ||
      (Number(a.variant_rank) || 0) - (Number(b.variant_rank) || 0))[0]
  }

  type Draft = Omit<Idea, "price" | "size" | "variantId" | "name" | "href" | "image" | "accent" | "brand"> & { p: any; v: any }
  const used = new Set<string>()
  const take = (list: Draft[], d: Draft | null) => {
    if (!d || used.has(d.productId) || list.length >= settings.perTab) return
    used.add(d.productId)
    list.push(d)
  }
  const draft = (tab: IdeaTab, p: any, why: string, tag: Idea["tag"], ring: number | null): Draft | null => {
    if (!usable(p)) return null
    const v = pickVariant(p)
    if (!v) return null
    return { tab, productId: p.id, why, tag, ring, p, v }
  }

  /* Restock */
  const restock: Draft[] = []
  const myTimes = new Map<string, number[]>()
  for (const o of myOrders) for (const id of new Set(o.lines.map((l) => l.productId))) {
    const list = myTimes.get(id) ?? []; list.push(o.at); myTimes.set(id, list)
  }
  const regular = new Set<string>()
  const due: Array<{ id: string; r: ReturnType<typeof rhythmOf> & {} }> = []
  for (const [id, times] of myTimes) {
    const r = rhythmOf(times, now)
    if (!r) continue
    regular.add(id)
    if (isDue(r)) due.push({ id, r })
  }
  due.sort((a, b) => Math.abs(a.r.pct - 100) - Math.abs(b.r.pct - 100))
  if (settings.tabs.restock) for (const { id, r } of due) {
    const why = r.pct <= 100 ? "Usually runs low about now" : `Due for a refill (last ${shortDate(r.lastAt)})`
    take(restock, draft("restock", catalog.get(id), why, null, Math.min(100, r.pct)))
  }

  /* Pairs well */
  const pairs: Draft[] = []
  const myRoots = new Set<string>()
  const myLines = new Set<string>()
  for (const id of myTimes.keys()) {
    const p = catalog.get(id)
    const path = pathOf(p)
    if (path[0]) myRoots.add(path[0].id)
    const line = lineOf(id); if (line) myLines.add(line)
  }
  let tryIdea: Draft | null = null
  if (settings.tabs.pairs) {
    const cartIds = [...inCart]
    const room = () => settings.perTab - (tryIdea ? 1 : 0)
    /* One category this store has never bought (best seller in it). */
    const rootsInStock = new Map<string, any[]>()
    for (const p of products) {
      const root = pathOf(p)[0]
      if (!root || myRoots.has(root.id) || !usable(p) || !pickVariant(p)) continue
      const list = rootsInStock.get(root.id) ?? []; list.push(p); rootsInStock.set(root.id, list)
    }
    if (myTimes.size && rootsInStock.size) {
      const score = (p: any) => stats.productStores.get(p.id) ?? 0
      const best = [...rootsInStock.entries()]
        .map(([rootId, list]) => ({ rootId, list: list.sort((a, b) => score(b) - score(a)), total: list.reduce((s, p) => s + score(p), 0) }))
        .sort((a, b) => b.total - a.total)[0]
      const root = tree.byId.get(best.rootId)
      const line = typeof meta(root).suggestionLine === "string" && String(meta(root).suggestionLine).trim()
        ? String(meta(root).suggestionLine).trim()
        : "Something you don't carry yet"
      tryIdea = draft("pairs", best.list[0], line, "TRY", null)
    }
    const candidates: Array<{ id: string; why: string; score: number }> = []
    for (const a of cartIds) {
      const name = catalog.get(a)?.title ?? ""
      for (const b of stats.productPairs.get(a) ?? []) candidates.push({ id: b.id, why: `Often stocked with ${name}`, score: b.lift * b.stores })
    }
    candidates.sort((x, y) => y.score - x.score)
    for (const c of candidates) {
      if (pairs.length >= room()) break
      if (regular.has(c.id)) continue
      take(pairs, draft("pairs", catalog.get(c.id), c.why, "PAIR", null))
    }
    /* Not enough product pairings: pair the cart's product lines. */
    if (pairs.length < room()) {
      const lineCands: Array<{ line: string; from: string; score: number }> = []
      for (const a of new Set(cartIds.map(lineOf).filter((x): x is string => !!x))) {
        for (const b of stats.linePairs.get(a) ?? []) lineCands.push({ line: b.id, from: a, score: b.lift * b.stores })
      }
      lineCands.sort((x, y) => y.score - x.score)
      for (const lc of lineCands) {
        if (pairs.length >= room()) break
        const fromName = tree.byId.get(lc.from)?.name ?? ""
        const pick = products
          .filter((p) => lineOf(p.id) === lc.line && !regular.has(p.id) && !used.has(p.id))
          .sort((a, b) => (stats.productStores.get(b.id) ?? 0) - (stats.productStores.get(a.id) ?? 0))
        for (const p of pick) {
          const before = pairs.length
          take(pairs, draft("pairs", p, `Often stocked alongside ${fromName}`, "PAIR", null))
          if (pairs.length > before) break
        }
      }
    }
    if (tryIdea && !used.has(tryIdea.productId)) { used.add(tryIdea.productId); pairs.push(tryIdea) }
  }

  /* New in */
  const fresh: Draft[] = []
  let freshTotal = 0
  if (settings.tabs.fresh) {
    const lastOrder = myOrders.reduce((m, o) => Math.max(m, o.at), 0)
    const since = Math.max(lastOrder || 0, now - 60 * DAY_MS)
    const mine = (p: any) => {
      if (!myTimes.size) return true
      const path = pathOf(p)
      const line = lineOf(p.id)
      return (line && myLines.has(line)) || (path[0] && myRoots.has(path[0].id))
    }
    const list = products
      .filter((p) => new Date(p.created_at).getTime() > since && mine(p) && usable(p) && pickVariant(p))
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    freshTotal = list.length
    for (const p of list) {
      const line = tree.byId.get(lineOf(p.id) ?? "")?.name
      take(fresh, draft("fresh", p, `New${line ? ` in ${line}` : ""}, ${shortDate(new Date(p.created_at).getTime())}`, "NEW", null))
    }
  }

  /* Prices for the chosen sizes, at this buyer's prices. */
  const all = [...restock, ...pairs, ...fresh]
  const priceOf = new Map<string, number>()
  if (all.length) {
    const { data } = await query.graph({
      entity: "product",
      fields: ["id", "variants.id", "variants.calculated_price.calculated_amount"],
      filters: { id: [...new Set(all.map((d) => d.productId))] },
      context: { variants: { calculated_price: QueryContext({ currency_code: "usd", customer: { groups: groups.map((g) => ({ id: g.id })) } }) } },
    })
    for (const p of (data ?? []) as any[]) for (const v of (p.variants ?? []) as any[]) {
      const amt = Number(v?.calculated_price?.calculated_amount)
      if (Number.isFinite(amt) && amt > 0) priceOf.set(v.id, amt)
    }
  }

  const finish = (d: Draft): Idea | null => {
    const price = priceOf.get(d.v.id)
    if (!price) return null
    const path = pathOf(d.p)
    const root = path[0]
    const sub = (d.p.categories ?? [])[0]?.handle ?? root?.handle
    const accentLevel = [...path].reverse().find((c) => typeof meta(c).accent === "string" && meta(c).accent)
    const brand = storeBrand(d.p.collection)
    return {
      tab: d.tab, productId: d.productId, why: d.why, tag: d.tag, ring: d.ring,
      name: String(d.p.title ?? ""),
      href: root && sub ? `/products/${root.handle}/${sub}/${d.p.handle}` : "/products",
      image: d.p.thumbnail ?? null,
      accent: accentLevel ? String(meta(accentLevel).accent) : null,
      brand: brand ? { name: brand.name, shades: brand.shades } : null,
      variantId: d.v.id,
      size: String(d.v.title ?? ""),
      price,
    }
  }

  const tabs = ([["restock", restock], ["pairs", pairs], ["fresh", fresh]] as Array<[IdeaTab, Draft[]]>)
    .map(([key, list]) => ({ key, label: TAB_LABELS[key], ideas: list.map(finish).filter((x): x is Idea => !!x) }))
    .filter((t) => t.ideas.length)
  return { firstName, tabs, freshTotal }
}
