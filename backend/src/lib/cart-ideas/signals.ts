/**
 * Cart ideas: the pure maths (no database), so it can be tested alone.
 *
 * - Reorder rhythm: when a store usually reorders a product, and how far
 *   it is into that gap now (owner, 2026-12-16: ordered 3+ times; due from
 *   85% of the usual gap until 3x it).
 * - Pairings: products (and product lines) bought in the same order,
 *   counted by STORE, never by order, so one big customer can't make a
 *   pairing. A pairing counts only when at least `minStores` different
 *   stores bought it (owner: 5, so no buyer can work out what one other
 *   shop stocks) and it's more likely than chance (lift).
 */

export const DAY_MS = 86_400_000

export type OrderLine = { productId: string; variantId: string | null; quantity: number }
export type OrderRow = { id: string; customerId: string; at: number; lines: OrderLine[] }

/* ───────────── Reorder rhythm ───────────── */

export type Rhythm = {
  /** Usual days between orders (median gap). */
  gapDays: number
  /** Days since the last order of it. */
  sinceDays: number
  /** How far into the usual gap, in % (100 = right on time). */
  pct: number
  lastAt: number
  orders: number
}

export const RHYTHM_RULES = { minOrders: 3, dueFrom: 0.85, dueUntil: 3, sameVisitDays: 2 }

/** Orders of one product by one store → its rhythm, or null when it has
 *  fewer than 3 separate orders. Orders within 2 days count as one. */
export function rhythmOf(times: number[], now: number, rules = RHYTHM_RULES): Rhythm | null {
  const sorted = [...times].sort((a, b) => a - b)
  const visits: number[] = []
  for (const t of sorted) {
    if (!visits.length || t - visits[visits.length - 1] > rules.sameVisitDays * DAY_MS) visits.push(t)
  }
  if (visits.length < rules.minOrders) return null
  const gaps = visits.slice(1).map((t, i) => (t - visits[i]) / DAY_MS).sort((a, b) => a - b)
  const mid = Math.floor(gaps.length / 2)
  const gapDays = gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2
  if (!(gapDays > 0)) return null
  const lastAt = visits[visits.length - 1]
  const sinceDays = (now - lastAt) / DAY_MS
  return { gapDays, sinceDays, pct: Math.round((sinceDays / gapDays) * 100), lastAt, orders: visits.length }
}

export function isDue(r: Rhythm, rules = RHYTHM_RULES): boolean {
  return r.sinceDays >= rules.dueFrom * r.gapDays && r.sinceDays <= rules.dueUntil * r.gapDays
}

/* ───────────── Pairings ───────────── */

export type Partner = { id: string; stores: number; lift: number }

export type PairStats = {
  builtAt: number
  /** Stores in the data (distinct customers with an order). */
  storeCount: number
  /** Product → products bought with it (best first). */
  productPairs: Map<string, Partner[]>
  /** Product line (deepest category) → lines bought with it. */
  linePairs: Map<string, Partner[]>
  /** Product → how many stores bought it. */
  productStores: Map<string, number>
  /** Variant → how many stores bought it (the usual size). */
  variantStores: Map<string, number>
}

export const PAIR_RULES = { minStores: 5, minLift: 1.2 }

function pairsOf(baskets: Array<{ customerId: string; keys: string[] }>, rules: typeof PAIR_RULES) {
  const stores = new Map<string, Set<string>>()
  const together = new Map<string, Map<string, Set<string>>>()
  const everyone = new Set<string>()
  for (const { customerId, keys } of baskets) {
    everyone.add(customerId)
    const uniq = [...new Set(keys)]
    for (const k of uniq) {
      let s = stores.get(k); if (!s) stores.set(k, (s = new Set())); s.add(customerId)
    }
    for (const a of uniq) for (const b of uniq) {
      if (a === b) continue
      let m = together.get(a); if (!m) together.set(a, (m = new Map()))
      let s = m.get(b); if (!s) m.set(b, (s = new Set())); s.add(customerId)
    }
  }
  const n = everyone.size
  const out = new Map<string, Partner[]>()
  for (const [a, m] of together) {
    const sa = stores.get(a)!.size
    const list: Partner[] = []
    for (const [b, s] of m) {
      if (s.size < rules.minStores) continue
      const lift = (s.size / sa) / (stores.get(b)!.size / n)
      if (lift < rules.minLift) continue
      list.push({ id: b, stores: s.size, lift })
    }
    list.sort((x, y) => y.lift * y.stores - x.lift * x.stores)
    if (list.length) out.set(a, list)
  }
  return { out, stores, storeCount: n }
}

/** `lineOf` maps a product to its product line (deepest category id), or
 *  null when it has none. */
export function buildPairStats(orders: OrderRow[], lineOf: (productId: string) => string | null, now = Date.now(), rules = PAIR_RULES): PairStats {
  const prod = pairsOf(orders.map((o) => ({ customerId: o.customerId, keys: o.lines.map((l) => l.productId) })), rules)
  const lines = pairsOf(orders.map((o) => ({
    customerId: o.customerId,
    keys: o.lines.map((l) => lineOf(l.productId)).filter((x): x is string => !!x),
  })), rules)
  const variantSets = new Map<string, Set<string>>()
  for (const o of orders) for (const l of o.lines) {
    if (!l.variantId) continue
    let s = variantSets.get(l.variantId); if (!s) variantSets.set(l.variantId, (s = new Set())); s.add(o.customerId)
  }
  return {
    builtAt: now,
    storeCount: prod.storeCount,
    productPairs: prod.out,
    linePairs: lines.out,
    productStores: new Map([...prod.stores].map(([k, s]) => [k, s.size])),
    variantStores: new Map([...variantSets].map(([k, s]) => [k, s.size])),
  }
}

/** "Dec 10" in the business's time zone. */
export function shortDate(t: number): string {
  return new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Chicago" })
}
