/**
 * Cart ideas (lib/cart-ideas). Run like lib/marketing/__tests__: esbuild
 * bundle with `@medusajs/framework/utils` aliased to a stub (Modules,
 * ContainerRegistrationKeys incl. QUERY / PG_CONNECTION, QueryContext,
 * model, MedusaService, Module), then `node --test`.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { buildPairStats, DAY_MS, isDue, rhythmOf, type OrderRow } from "../signals"
import { cartIdeas, readSettings } from "../index"

const NOW = Date.UTC(2026, 11, 16, 18)
const daysAgo = (d: number) => NOW - d * DAY_MS

describe("reorder rhythm", () => {
  it("needs 3 separate orders; orders 2 days apart count once", () => {
    assert.equal(rhythmOf([daysAgo(40), daysAgo(20)], NOW), null)
    assert.equal(rhythmOf([daysAgo(40), daysAgo(39), daysAgo(20)], NOW), null)
    const r = rhythmOf([daysAgo(63), daysAgo(42), daysAgo(21)], NOW)!
    assert.equal(r.gapDays, 21)
    assert.equal(r.pct, 100)
    assert.equal(isDue(r), true)
  })
  it("due from 85% of the gap until 3x it", () => {
    assert.equal(isDue(rhythmOf([daysAgo(60), daysAgo(40), daysAgo(20)], NOW + 0 * DAY_MS)!), true) // 20/20
    assert.equal(isDue(rhythmOf([daysAgo(50), daysAgo(30), daysAgo(10)], NOW)!), false) // 10/20
    assert.equal(isDue(rhythmOf([daysAgo(110), daysAgo(90), daysAgo(70)], NOW)!), false) // 70/20 > 3x
  })
})

describe("pairings", () => {
  const order = (id: string, customerId: string, products: string[]): OrderRow =>
    ({ id, customerId, at: NOW, lines: products.map((p) => ({ productId: p, variantId: `v_${p}`, quantity: 1 })) })
  it("count stores, not orders, and need 5 stores", () => {
    const orders: OrderRow[] = []
    /* One store buys A+B together 20 times: not a pairing. */
    for (let i = 0; i < 20; i++) orders.push(order(`o${i}`, "cus_big", ["A", "B"]))
    for (let i = 0; i < 10; i++) orders.push(order(`x${i}`, `cus_${i}`, ["C"]))
    let stats = buildPairStats(orders, () => null)
    assert.equal(stats.productPairs.get("A"), undefined)
    /* Five different stores buy A+B: a pairing. */
    for (let i = 0; i < 4; i++) orders.push(order(`p${i}`, `cus_${i}`, ["A", "B"]))
    stats = buildPairStats(orders, () => null)
    assert.equal(stats.productPairs.get("A")?.[0].id, "B")
    assert.equal(stats.productPairs.get("A")?.[0].stores, 5)
  })
  it("skips a product everyone buys anyway (no lift)", () => {
    const orders: OrderRow[] = []
    for (let i = 0; i < 10; i++) orders.push(order(`o${i}`, `cus_${i}`, i < 6 ? ["A", "POP"] : ["POP"]))
    const stats = buildPairStats(orders, () => null)
    assert.equal(stats.productPairs.get("A"), undefined) // lift 1.0
  })
})

/* ───────── assembled ideas against a fake container ───────── */
function world(opts: { orders: any[]; cartItems: string[]; settings?: any; products: any[] }) {
  const cats: Record<string, any> = {
    c_flower: { id: "c_flower", name: "Flower", handle: "flower", parent_category_id: null, metadata: {} },
    c_exo: { id: "c_exo", name: "Exotic", handle: "exotic", parent_category_id: "c_flower", metadata: { accent: "tier-exotic", tier_key: "exotic" } },
    c_cla: { id: "c_cla", name: "Classic", handle: "classic", parent_category_id: "c_flower", metadata: { accent: "tier-classic", tier_key: "classic" } },
    c_pre: { id: "c_pre", name: "Pre-Rolls", handle: "pre-rolls", parent_category_id: null, metadata: { suggestionLine: "An easy add-on at the register" } },
  }
  const query = {
    graph: async ({ entity, filters }: any) => {
      if (entity === "customer") return { data: [{ id: "cus_me", first_name: "Dana", groups: [{ id: "g_app", name: "approved" }] }] }
      if (entity === "product_category") return { data: Object.values(cats) }
      if (entity === "cart") return { data: [{ id: "cart_abcdef1", customer_id: "cus_me", items: opts.cartItems.map((p) => ({ product_id: p })) }] }
      if (entity === "order") {
        const rows = filters?.customer_id ? opts.orders.filter((o) => o.customer_id === filters.customer_id) : opts.orders
        return { data: rows }
      }
      if (entity === "product") {
        if (filters?.id) {
          return { data: opts.products.filter((p) => filters.id.includes(p.id)).map((p) => ({
            id: p.id, variants: p.variants.map((v: any) => ({ id: v.id, calculated_price: { calculated_amount: v.price } })) })) }
        }
        return { data: opts.products }
      }
      return { data: [] }
    },
  }
  const levels = new Map<string, any[]>()
  for (const p of opts.products) for (const v of p.variants) levels.set(`ii_${v.id}`, [{ stocked_quantity: v.stock, reserved_quantity: 0 }])
  const pg = {
    raw: async (sql: string) => {
      if (sql.includes("information_schema")) return { rows: [{ table_name: "product" }, { table_name: "price" }] }
      if (sql.includes("inventory_level")) return { rows: [...levels].map(([id, l]) => ({ inventory_item_id: id, ...l[0] })) }
      return { rows: [{ fp: "fp1" }] }
    },
  }
  const settings = { getSetting: async () => opts.settings ?? null }
  const services: Record<string, any> = { query, PG_CONNECTION: pg, mbsSettingsModuleService: settings }
  return { resolve: (k: string) => services[k] ?? services[String(k).toLowerCase()] }
}

const prod = (id: string, cat: string, createdDaysAgo: number, stock = 5, price = 600) => ({
  id, title: id, handle: id.toLowerCase(), thumbnail: null, created_at: new Date(daysAgo(createdDaysAgo)).toISOString(),
  categories: [{ id: cat, handle: cat }], collection: null,
  variants: [{ id: `v_${id}`, title: "QP", manage_inventory: true, variant_rank: 0, price, stock,
    inventory_items: [{ required_quantity: 1, inventory_item_id: `ii_v_${id}` }] }],
})

describe("assembled ideas", () => {
  it("restock, pairs (product and line level), a TRY category and new in", async () => {
    const products = [prod("LIP", "c_exo", 200), prod("GJR", "c_exo", 200), prod("GOD", "c_exo", 200), prod("NL", "c_cla", 200),
      prod("ANY", "c_exo", 3), prod("SOLD", "c_exo", 2, 0), prod("PRE", "c_pre", 100, 5, 90)]
    const ord = (id: string, customer: string, days: number, items: string[]) =>
      ({ id, customer_id: customer, created_at: new Date(daysAgo(days)).toISOString(), status: "pending",
        items: items.map((p) => ({ product_id: p, variant_id: `v_${p}`, quantity: 1, unit_price: 600 })) })
    const orders = [
      /* My store: LIP every 21 days, last 21 days ago → due. */
      ord("m1", "cus_me", 63, ["LIP"]), ord("m2", "cus_me", 42, ["LIP"]), ord("m3", "cus_me", 21, ["LIP", "GJR"]),
      /* Five other stores buy GJR with GOD. */
      ...[1, 2, 3, 4, 5].map((i) => ord(`o${i}`, `cus_${i}`, 30, ["GJR", "GOD"])),
      ...[6, 7, 8, 9, 10].map((i) => ord(`n${i}`, `cus_${i}`, 30, ["NL"])),
    ]
    const scope = world({ orders, cartItems: ["GJR"], products })
    const out = (await cartIdeas(scope, "cus_me", "cart_abcdef1"))!
    assert.equal(out.firstName, "Dana")
    const by = Object.fromEntries(out.tabs.map((t) => [t.key, t.ideas]))
    assert.deepEqual(by.restock.map((i: any) => [i.productId, i.ring, i.why]), [["LIP", 100, "Usually runs low about now"]])
    assert.deepEqual(by.pairs.map((i: any) => [i.productId, i.tag]), [["GOD", "PAIR"], ["PRE", "TRY"]])
    assert.equal(by.pairs[0].why, "Often stocked with GJR")
    assert.equal(by.pairs[1].why, "An easy add-on at the register")
    assert.equal(by.pairs[1].price, 90)
    /* New since my last order (21 days ago), in my lines; sold out left out. */
    assert.deepEqual(by.fresh.map((i: any) => i.productId), ["ANY"])
    assert.equal(out.freshTotal, 1)
    assert.equal(by.restock[0].href, "/products/flower/c_exo/lip")
  })
  it("settings switch tabs off and exclude products", async () => {
    const s = readSettings({ tabs: { pairs: false }, perTab: 9, excludeProductIds: ["x"] })
    assert.equal(s.tabs.pairs, false)
    assert.equal(s.perTab, 5)
    const products = [prod("LIP", "c_exo", 200), prod("ANY", "c_exo", 3)]
    const orders = [1, 2, 3].map((n) => ({ id: `m${n}`, customer_id: "cus_me", created_at: new Date(daysAgo(n * 21)).toISOString(), status: "pending",
      items: [{ product_id: "LIP", variant_id: "v_LIP", quantity: 1, unit_price: 600 }] }))
    const scope = world({ orders, cartItems: [], products, settings: { tabs: { restock: false }, excludeProductIds: ["ANY"] } })
    const out = (await cartIdeas(scope, "cus_me", null))!
    assert.deepEqual(out.tabs.map((t) => t.key), [])
  })
})
