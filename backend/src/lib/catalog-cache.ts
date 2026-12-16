import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * In-process cache for the storefront catalog (/store/mbs/products, full
 * list and index view). Building it is a ~2s query.graph (every variant's
 * calculated price, inventory, categories…), and the storefront asks for
 * it on every catalog page view; under bursts the requests queued behind
 * each other for 10–60s (audit 2026-11-16).
 *
 * What's cached, and how it stays correct:
 *   - Products, categories, brands and prices are cached per pricing key
 *     (anonymous, or the buyer's customer-group ids: 5 pricing modes, so
 *     a handful of entries). An entry is used only while the catalog
 *     fingerprint is unchanged: a hash of every row of the product*,
 *     price* and image tables (products, variants, options, images,
 *     categories, collections, attributes, their links, price sets, price
 *     lists and rules). Any edit, receiving, Save & Apply or price change
 *     changes it, whichever code path made the change, so there's no event
 *     to miss. The fingerprint is re-read at most every FP_TTL_MS, and an
 *     entry is rebuilt after MAX_AGE_MS regardless (time-based price-list
 *     starts / ends change prices without changing a row).
 *   - Stock is never cached with it: each response gets the inventory
 *     levels read fresh (one small query, shared for STOCK_TTL_MS).
 *
 * Concurrent requests for the same entry share one build (single flight).
 * Callers fall back to the uncached query if anything here throws.
 *
 * Stale-while-revalidate (owner, 2026-12-14: "website speed slowed again").
 * A build now takes ~4s (355 products), and with light traffic spread over
 * several pricing keys the 10-minute expiry or a catalog edit was hit by
 * about 1 catalog visit in 4, which then waited 4–8s. Now:
 *   - A stale entry (catalog changed, or older than MAX_AGE_MS) is still
 *     served while a fresh one builds in the background; the change shows
 *     a few seconds later. Stock stays live (overlaid per response), and
 *     carts / checkout price through Medusa, never through this cache.
 *   - Only an entry never built, or older than HARD_MAX_MS (a warmer that
 *     stopped), makes the caller wait.
 *   - A warmer (every WARM_EVERY_MS) rebuilds entries used in the last
 *     IDLE_MS whose catalog changed or that are near MAX_AGE_MS, one at a
 *     time, so visitors rarely even see a stale one.
 *   - A failed background build keeps the last good entry and is retried
 *     on the next request or warm tick.
 */

const FP_TTL_MS = 5_000
const STOCK_TTL_MS = 2_000
const MAX_AGE_MS = 10 * 60_000
const HARD_MAX_MS = 60 * 60_000
const WARM_EVERY_MS = 30_000
const IDLE_MS = 6 * 60 * 60_000

export type Level = { stocked_quantity: number; reserved_quantity: number }

let tables: Promise<string[]> | null = null
let fp: { at: number; value: Promise<string> } | null = null
let stock: { at: number; value: Promise<Map<string, Level[]>> } | null = null
type Entry = {
  /** Fingerprint and start time of the build that made `products`. */
  fp: string
  at: number
  products: any[] | null
  pending: Promise<any[]> | null
  /** The latest caller's build (same pricing for every caller of a key). */
  build: () => Promise<any[]>
  usedAt: number
}
const entries = new Map<string, Entry>()
let warmScope: any = null
let warmer: ReturnType<typeof setInterval> | null = null
let warming = false

function pgOf(scope: any) {
  return scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
}

async function fingerprintTables(pg: any): Promise<string[]> {
  const { rows } = await pg.raw(
    `select table_name from information_schema.tables
      where table_schema = current_schema() and table_type = 'BASE TABLE'
        and (table_name like 'product%' or table_name like 'price%' or table_name = 'image')
      order by table_name`,
  )
  const names = rows.map((r: any) => String(r.table_name))
  if (!names.includes("product") || !names.includes("price")) {
    throw new Error(`catalog cache: product / price tables not found (${names.join(", ")})`)
  }
  console.info(`[catalog-cache] fingerprint tables: ${names.join(", ")}`)
  return names
}

/** Changes whenever any row of a catalog table is added, changed or
 *  removed (row hashes summed, so order doesn't matter). */
export async function catalogFingerprint(scope: any): Promise<string> {
  const now = Date.now()
  if (fp && now - fp.at < FP_TTL_MS) return fp.value
  const pg = pgOf(scope)
  const value = (async () => {
    tables ??= fingerprintTables(pg).catch((e) => { tables = null; throw e })
    const names = await tables
    const parts = names.map((t) => `(select count(*) || ':' || coalesce(sum(hashtext(x::text)::bigint), 0) from "${t}" x)`)
    const { rows } = await pg.raw(`select md5(${parts.join(" || '|' || ")}) as fp`)
    if (Date.now() - now > 300) console.warn(`[catalog-cache] fingerprint took ${Date.now() - now}ms`)
    return String(rows[0].fp)
  })()
  fp = { at: now, value }
  value.catch(() => { if (fp?.value === value) fp = null })
  return value
}

/** The cached products for this key. Fresh ones are returned as they are;
 *  stale ones too, while a rebuild runs in the background. Treat the result
 *  as shared: only `catalogBodyWithStock` may change it. */
export async function cachedCatalog(key: string, fingerprint: string, build: () => Promise<any[]>, scope?: any): Promise<any[]> {
  const now = Date.now()
  if (scope) startWarmer(scope)
  let e = entries.get(key)
  if (!e) {
    e = { fp: fingerprint, at: 0, products: null, pending: null, build, usedAt: now }
    entries.set(key, e)
  }
  e.build = build
  e.usedAt = now
  const fresh = e.fp === fingerprint && now - e.at < MAX_AGE_MS
  if (e.products && fresh) return e.products
  const reason = !e.products ? "first use" : e.fp !== fingerprint ? "catalog changed" : "max age"
  const pending = refresh(key, e, fingerprint, reason)
  if (e.products && now - e.at < HARD_MAX_MS) {
    pending.catch(() => {}) // logged in refresh; the last good entry stays
    return e.products
  }
  return pending
}

/** One build per entry at a time; the result replaces the entry only when
 *  it succeeds. */
function refresh(key: string, e: Entry, fingerprint: string, reason: string): Promise<any[]> {
  if (e.pending) return e.pending
  const started = Date.now()
  const background = !!e.products
  const p = e.build().then((list) => {
    e.products = list
    e.fp = fingerprint
    e.at = started
    console.info(`[catalog-cache] built ${key} (${reason}${background ? ", background" : ""}): ${list.length} products in ${Date.now() - started}ms`)
    return list
  }, (err) => {
    console.warn(`[catalog-cache] build ${key} failed (${reason}): ${err?.message ?? err}`)
    throw err
  }).finally(() => { if (e.pending === p) e.pending = null })
  e.pending = p
  return p
}

function startWarmer(scope: any) {
  warmScope = scope
  if (warmer) return
  warmer = setInterval(() => { void warm() }, WARM_EVERY_MS)
  warmer.unref?.()
}

/** Rebuild, one after another, the entries visitors used lately whose
 *  catalog changed or that expire before the next tick. */
export async function warm(): Promise<string[]> {
  if (warming || !warmScope) return []
  warming = true
  const done: string[] = []
  try {
    const fingerprint = await catalogFingerprint(warmScope)
    const now = Date.now()
    for (const [key, e] of entries) {
      if (now - e.usedAt > IDLE_MS) { entries.delete(key); continue }
      if (!e.products || e.pending) continue
      const changed = e.fp !== fingerprint
      if (!changed && Date.now() - e.at < MAX_AGE_MS - 2 * WARM_EVERY_MS) continue
      try {
        await refresh(key, e, fingerprint, changed ? "warm, catalog changed" : "warm, max age")
        done.push(key)
      } catch { /* logged; retried next tick */ }
    }
  } catch (err: any) {
    console.warn(`[catalog-cache] warm failed: ${err?.message ?? err}`)
  } finally {
    warming = false
  }
  return done
}

/** Tests only. */
export const __test = {
  reset() { entries.clear(); fp = null; stock = null; tables = null; warmScope = null; if (warmer) clearInterval(warmer); warmer = null; warming = false },
  entries,
  setWarmScope(s: any) { warmScope = s },
  clearFingerprint() { fp = null },
}

async function freshStock(scope: any): Promise<Map<string, Level[]>> {
  const now = Date.now()
  if (stock && now - stock.at < STOCK_TTL_MS) return stock.value
  const pg = pgOf(scope)
  const value = (async () => {
    const { rows } = await pg.raw(
      `select inventory_item_id, stocked_quantity, reserved_quantity
         from inventory_level where deleted_at is null`,
    )
    const byItem = new Map<string, Level[]>()
    for (const r of rows) {
      const list = byItem.get(r.inventory_item_id) ?? []
      list.push({ stocked_quantity: Number(r.stocked_quantity), reserved_quantity: Number(r.reserved_quantity) })
      byItem.set(r.inventory_item_id, list)
    }
    return byItem
  })()
  stock = { at: now, value }
  value.catch(() => { if (stock?.value === value) stock = null })
  return value
}

/** Stock per inventory item, read fresh (shared for a moment). For callers
 *  that read cached products without changing them (cart ideas). */
export function currentStock(scope: any): Promise<Map<string, Level[]>> {
  return freshStock(scope)
}

/** Serialize the cached products with stock read now. The overlay and the
 *  stringify run without an await between them, so concurrent requests
 *  can't see each other's stock. */
export async function catalogBodyWithStock(scope: any, products: any[]): Promise<string> {
  const levels = await freshStock(scope)
  for (const p of products) {
    for (const v of p.variants ?? []) {
      for (const ii of v.inventory_items ?? []) {
        if (ii?.inventory && ii.inventory_item_id) ii.inventory.location_levels = levels.get(ii.inventory_item_id) ?? []
      }
    }
  }
  return JSON.stringify({ products, count: products.length })
}
