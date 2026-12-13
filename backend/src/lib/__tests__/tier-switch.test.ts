/**
 * Tests for lib/tier-switch.ts and lib/sku-renames.ts. node:test with a
 * fake container (product / inventory / pricing / settings / pg / event
 * bus) and a fake QuickBooks API on global fetch. Run like
 * lib/messages/__tests__: esbuild-bundle with `@medusajs/framework/utils`
 * aliased to a stub (Modules, ContainerRegistrationKeys, Module,
 * MedusaService, model) and `@medusajs/medusa/core-flows` to an empty
 * stub, then `node --test` the bundle.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import { __test, applyTierSwitch, planTierSwitch, renamedItemName, TierSwitchError } from "../tier-switch"
import { currentSkuOf, recordSkuRename } from "../sku-renames"

/* ---------- profile: CBD flower, Classic / Exotic, QP / Half / LB ---------- */
const sizes = [
  { sizeKey: "qp", label: "QP", multiplier: 1 },
  { sizeKey: "half", label: "½", multiplier: 2 },
  { sizeKey: "lb", label: "LB", multiplier: 4 },
]
const profile: any = {
  key: "flower_cbd", displayName: "CBD Flower", parentCategoryName: "Flower", qboCategoryBranch: "CBD",
  pricingModel: "tier", variants: sizes,
  subcategories: [
    { key: "classic", label: "Classic", medusaName: "Classic" },
    { key: "exotic", label: "Exotic", medusaName: "Exotic" },
    { key: "super", label: "Super", medusaName: "Super", variants: [{ sizeKey: "qp", label: "QP", multiplier: 1 }] },
  ],
}
const ctx: any = {
  profile,
  tierPrices: { classic: { qp: 300, half: 560, lb: 1050 }, exotic: { qp: 400, half: 760, lb: 1450 }, super: { qp: 500 } },
  shippingRates: null,
  subcategoryIds: { classic: "pcat_cla", exotic: "pcat_exo", super: "pcat_sup" },
  subcategoryHandles: { classic: "cbd-classic", exotic: "cbd-exotic", super: "cbd-super" },
  enumRootHandle: "flower-cbd",
}
__test.profileFor = async (_c, _v, cats) => {
  const fromKey = Object.keys(ctx.subcategoryIds).find((k) => cats.includes(ctx.subcategoryIds[k]))
  return fromKey ? { profile, ctx, fromKey } : null
}

/* ---------- fake store ---------- */
type Store = ReturnType<typeof makeStore>
function makeStore() {
  const product: any = {
    id: "prod_1", title: "Gelato", handle: "exotic-gelato", status: "published",
    metadata: { coa: "x" }, categories: [{ id: "pcat_exo" }, { id: "pcat_featured" }],
  }
  const variants: any[] = sizes.map((s, i) => ({
    id: `var_${s.sizeKey}`, product_id: "prod_1", sku: `flo-cbd-exo-hyb-gel-${s.sizeKey}`, weight: 1000 + i,
    metadata: { tier_key: "exotic", size_key: s.sizeKey, profile_key: "flower_cbd" },
    price_set: { id: `ps_${i}`, prices: [
      { id: `price_${s.sizeKey}`, amount: ctx.tierPrices.exotic[s.sizeKey], currency_code: "usd", price_list_id: null },
      { id: `pl_${s.sizeKey}`, amount: 999, currency_code: "usd", price_list_id: "plist_owner" },
    ] },
    inventory_items: [{ inventory: { id: "iitem_1", sku: "flo-cbd-exo-hyb-gel" } }],
  }))
  const others: any[] = [] // other products (for clash tests)
  const inventory: any[] = [{ id: "iitem_1", sku: "flo-cbd-exo-hyb-gel" }]
  const prices = new Map<string, number>(variants.map((v) => [v.price_set.prices[0].id, v.price_set.prices[0].amount]))
  const settings = new Map<string, any>()
  const events: any[] = []
  const sql: Array<{ sql: string; b: any[] }> = []
  let failOn: string | null = null
  return { product, variants, others, inventory, prices, settings, events, sql, fail: (k: string | null) => { failOn = k }, get failOn() { return failOn } }
}

let store: Store
let qboItems: any[]
let qboConnected: boolean
let qboFail: boolean
let qboPosts: any[]

function container(s: Store) {
  const maybeFail = (k: string) => { if (s.failOn === k) throw new Error(`boom:${k}`) }
  const graph = async ({ entity, filters }: any) => {
    if (entity !== "product") throw new Error(`entity ${entity}`)
    if (filters.id) {
      return { data: filters.id === s.product.id ? [{ ...s.product, variants: s.variants.map((v) => ({ ...v, inventory_items: [{ inventory: { ...s.inventory[0] } }] })) }] : [] }
    }
    const hs: string[] = filters.handle
    return { data: [s.product, ...s.others].filter((p) => hs.includes(p.handle)) }
  }
  const services: Record<string, any> = {
    query: { graph },
    product: {
      async listProductVariants(f: any) {
        const all = [...s.variants.map((v) => ({ ...v, product: s.product })), ...s.others.flatMap((p) => (p.variants ?? []).map((v: any) => ({ ...v, product: p })))]
        return all.filter((v) => f.sku.includes(v.sku))
      },
      async updateProductVariants(id: string, d: any) { maybeFail("variant"); Object.assign(s.variants.find((v) => v.id === id), d) },
      async listProducts() { return [{ id: s.product.id, metadata: s.product.metadata }] },
      async updateProducts(id: string, d: any) {
        maybeFail("product")
        if (d.handle) s.product.handle = d.handle
        if (d.category_ids) s.product.categories = d.category_ids.map((x: string) => ({ id: x }))
        if (d.metadata) s.product.metadata = d.metadata
      },
    },
    inventory: {
      async listInventoryItems(f: any) { return s.inventory.filter((i) => i.sku === f.sku) },
      async updateInventoryItems(d: any) { maybeFail("inventory"); Object.assign(s.inventory.find((i) => i.id === d.id), d) },
    },
    pricing: { async updatePrices(list: any[]) { maybeFail("prices"); for (const p of list) s.prices.set(p.id, p.amount) } },
    qbo_connection: {
      async listQboConnections() {
        return qboConnected ? [{ id: "c1", realm_id: "r1", environment: "production", access_token: "t", refresh_token: "r", access_expires_at: new Date(Date.now() + 3_600_000).toISOString() }] : []
      },
      async updateQboConnections() {},
    },
    pg_connection: { async raw(sqlText: string, b: any[]) { s.sql.push({ sql: sqlText, b }); return { rows: sqlText.includes("count(*)") ? [{ id: "rec_1", invoice_number: "INV-9", qbo_bill_id: "B1", n: 1 }] : [] } } },
    mbsSettingsModuleService: {
      async getSetting(k: string, d: any = null) { return s.settings.has(k) ? s.settings.get(k) : d },
      async setSetting(k: string, v: any) { s.settings.set(k, v) },
    },
    event_bus: { async emit(e: any) { s.events.push(e) } },
    logger: { info() {}, warn() {}, error() {} },
  }
  return { resolve(k: string) { if (!(k in services)) throw new Error(`unexpected resolve ${k}`); return services[k] } }
}

/* Fake QuickBooks: query by Sku / Name, sparse item update, categories. */
;(globalThis as any).fetch = async (url: string, init?: any) => {
  const headers = { get: () => null }
  const ok = (j: unknown) => ({ ok: true, status: 200, headers, json: async () => j, text: async () => JSON.stringify(j) })
  if (qboFail) return { ok: false, status: 503, headers, json: async () => ({}), text: async () => "Service Unavailable" }
  const u = new URL(url)
  if (u.pathname.endsWith("/query")) {
    const q = u.searchParams.get("query") ?? ""
    const sku = /Sku = '([^']*)'/.exec(q)?.[1]
    const name = /Name = '([^']*)'/.exec(q)?.[1]
    const all = [...qboItems, { Id: "90", Name: "Flower", Type: "Category" }, { Id: "91", Name: "CBD", Type: "Category", ParentRef: { value: "90" } }, { Id: "92", Name: "Classic", Type: "Category", ParentRef: { value: "91" } }]
    const hit = all.filter((i) => (sku != null && i.Sku === sku) || (name != null && i.Name === name))
    const typed = /Type = 'Category'/.test(q) ? hit.filter((i) => i.Type === "Category") : hit
    return ok({ QueryResponse: { Item: typed } })
  }
  if (u.pathname.endsWith("/item") && init?.method === "POST") {
    const body = JSON.parse(init.body)
    qboPosts.push(body)
    const it = qboItems.find((i) => i.Id === body.Id)
    if (!it) return ok({ Item: { ...body, Id: String(100 + qboPosts.length), SyncToken: "0" } })
    Object.assign(it, body, { SyncToken: String(Number(it.SyncToken) + 1) })
    return ok({ Item: it })
  }
  throw new Error(`unexpected QBO call ${url}`)
}

beforeEach(() => {
  store = makeStore()
  qboConnected = true
  qboFail = false
  qboPosts = []
  qboItems = [{ Id: "409", SyncToken: "3", Name: "Gelato · CBD Exotic", Sku: "flo-cbd-exo-hyb-gel", Type: "Inventory", ParentRef: { value: "77" } }]
})

const by = { userId: "user_1", name: "Sam Momin" }

describe("tier switch: plan", () => {
  it("works out SKUs, prices, handle, categories and the QBO rename", async () => {
    const plan = await planTierSwitch(container(store), "prod_1", "classic")
    assert.equal(plan.from.key, "exotic")
    assert.deepEqual(plan.baseSku, { from: "flo-cbd-exo-hyb-gel", to: "flo-cbd-cla-hyb-gel" })
    assert.deepEqual(plan.handle, { from: "exotic-gelato", to: "classic-gelato" })
    assert.deepEqual(plan.categoryIds.to, ["pcat_cla", "pcat_featured"])
    assert.deepEqual(plan.variants.map((v) => [v.sku.to, v.price.from, v.price.to]), [
      ["flo-cbd-cla-hyb-gel-qp", 400, 300], ["flo-cbd-cla-hyb-gel-half", 760, 560], ["flo-cbd-cla-hyb-gel-lb", 1450, 1050],
    ])
    assert.equal(plan.variants[0].price.priceId, "price_qp") // the base price, not the price-list one
    assert.deepEqual(plan.qbo, { status: "rename", itemId: "409", syncToken: "3", name: { from: "Gelato · CBD Exotic", to: "Gelato · CBD Classic" }, parentFrom: "77" })
    assert.deepEqual(plan.categoryPath, ["Flower", "CBD", "Classic"])
    assert.equal(qboPosts.length, 0, "planning writes nothing to QuickBooks")
  })

  it("refuses a tier with other sizes, the same tier, and an unknown tier", async () => {
    await assert.rejects(planTierSwitch(container(store), "prod_1", "super"), /different sizes/)
    await assert.rejects(planTierSwitch(container(store), "prod_1", "exotic"), /already in Exotic/)
    await assert.rejects(planTierSwitch(container(store), "prod_1", "rapper"), TierSwitchError)
  })

  it("refuses when the strain is already in the target tier (no duplicate product)", async () => {
    store.others.push({ id: "prod_2", title: "Gelato", handle: "classic-gelato", categories: [{ id: "pcat_cla" }], variants: [] })
    await assert.rejects(planTierSwitch(container(store), "prod_1", "classic"), (e: any) =>
      /already a "Gelato" in Classic/.test(e.message) && e.status === 409 && e.existing?.id === "prod_2")
  })

  it("refuses when another product has the new SKU", async () => {
    store.others.push({ id: "prod_3", title: "Gelatoo", handle: "x", categories: [], variants: [{ id: "v9", sku: "flo-cbd-cla-hyb-gel-qp" }] })
    await assert.rejects(planTierSwitch(container(store), "prod_1", "classic"), /flo-cbd-cla-hyb-gel-qp belongs to "Gelatoo"/)
  })

  it("refuses when QuickBooks already has an item on the new SKU (no duplicate item)", async () => {
    qboItems.push({ Id: "500", SyncToken: "0", Name: "Gelato · Classic", Sku: "flo-cbd-cla-hyb-gel", Type: "Inventory" })
    await assert.rejects(planTierSwitch(container(store), "prod_1", "classic"), /QuickBooks already has an item with SKU flo-cbd-cla-hyb-gel/)
  })

  it("refuses with nothing changed when QuickBooks doesn't answer", async () => {
    qboFail = true
    await assert.rejects(planTierSwitch(container(store), "prod_1", "classic"), /didn't answer/)
  })

  it("takes the category-scoped address when another category owns the plain one", async () => {
    store.others.push({ id: "prod_4", title: "Gelato", handle: "classic-gelato", categories: [{ id: "pcat_cbg_classic" }], variants: [] })
    const plan = await planTierSwitch(container(store), "prod_1", "classic")
    assert.equal(plan.handle.to, "cbd-classic-gelato")
  })
})

describe("tier switch: apply", () => {
  it("switches everything and renames the one QBO item", async () => {
    const c = container(store)
    const plan = await planTierSwitch(c, "prod_1", "classic")
    const r = await applyTierSwitch(c, plan, by)
    assert.equal(store.product.handle, "classic-gelato")
    assert.deepEqual(store.product.categories.map((x: any) => x.id), ["pcat_cla", "pcat_featured"])
    assert.deepEqual(store.product.metadata.previous_handles, ["exotic-gelato"])
    assert.equal(store.product.metadata.coa, "x", "other metadata kept")
    assert.equal(store.product.metadata.tier_changes[0].by, "Sam Momin")
    assert.deepEqual(store.variants.map((v) => v.sku), ["flo-cbd-cla-hyb-gel-qp", "flo-cbd-cla-hyb-gel-half", "flo-cbd-cla-hyb-gel-lb"])
    assert.ok(store.variants.every((v) => v.metadata.tier_key === "classic" && v.metadata.profile_key === "flower_cbd"))
    assert.equal(store.inventory[0].sku, "flo-cbd-cla-hyb-gel")
    assert.equal(store.prices.get("price_qp"), 300)
    assert.equal(store.prices.get("pl_qp"), undefined, "price-list prices untouched (re-applied by subscribers)")
    /* One QBO write: the same item, new SKU, name and category. */
    const itemPosts = qboPosts.filter((p) => p.Id === "409")
    assert.equal(itemPosts.length, 1)
    assert.equal(itemPosts[0].Sku, "flo-cbd-cla-hyb-gel")
    assert.equal(itemPosts[0].Name, "Gelato · CBD Classic")
    assert.equal(itemPosts[0].sparse, true)
    assert.deepEqual(itemPosts[0].ParentRef, { value: "92" })
    assert.equal(qboItems.filter((i) => i.Type !== "Category").length, 1, "no second QBO item")
    assert.match(r.qbo, /now has SKU flo-cbd-cla-hyb-gel/)
    /* History lines, SKU map, price refresh. */
    const upd = store.sql.find((x) => x.sql.includes("update receiving_record"))!
    assert.deepEqual(upd.b.slice(0, 5), ["prod_1", "classic", "Classic", "flo-cbd-cla-hyb-gel", "classic-gelato"])
    assert.deepEqual(store.settings.get("sku_renames").map((x: any) => [x.from, x.to]), [["flo-cbd-exo-hyb-gel", "flo-cbd-cla-hyb-gel"]])
    assert.deepEqual(store.events, [{ name: "receiving.tier_changed", data: { profile_key: "flower_cbd", product_id: "prod_1" } }])
  })

  it("keeps a plain QBO name and skips a taken name", async () => {
    qboItems[0].Name = "Gelato"
    let plan = await planTierSwitch(container(store), "prod_1", "classic")
    assert.equal((plan.qbo as any).name.to, "Gelato")
    qboItems[0].Name = "Gelato · CBD Exotic"
    qboItems.push({ Id: "600", Name: "Gelato · CBD Classic", Sku: "other", Type: "Inventory" })
    plan = await planTierSwitch(container(store), "prod_1", "classic")
    await applyTierSwitch(container(store), plan, by)
    const post = qboPosts.find((p) => p.Id === "409")
    assert.equal(post.Name, undefined, "keeps its name rather than colliding")
    assert.equal(post.Sku, "flo-cbd-cla-hyb-gel")
  })

  it("with no QBO item yet changes Medusa only", async () => {
    qboItems = []
    const plan = await planTierSwitch(container(store), "prod_1", "classic")
    assert.equal(plan.qbo.status, "none")
    const r = await applyTierSwitch(container(store), plan, by)
    assert.equal(qboPosts.length, 0)
    assert.match(r.qbo, /next push uses the new SKU/)
    assert.equal(store.inventory[0].sku, "flo-cbd-cla-hyb-gel")
  })

  it("changes nothing when QuickBooks refuses the rename", async () => {
    const c = container(store)
    const plan = await planTierSwitch(c, "prod_1", "classic")
    qboFail = true
    await assert.rejects(applyTierSwitch(c, plan, by), /Nothing was changed/)
    assert.equal(store.product.handle, "exotic-gelato")
    assert.equal(store.inventory[0].sku, "flo-cbd-exo-hyb-gel")
    assert.equal(store.variants[0].sku, "flo-cbd-exo-hyb-gel-qp")
  })

  it("undoes the Medusa writes and the QBO rename when a later write fails", async () => {
    const c = container(store)
    const plan = await planTierSwitch(c, "prod_1", "classic")
    store.fail("product")
    await assert.rejects(applyTierSwitch(c, plan, by), /failed and was undone/)
    assert.equal(store.product.handle, "exotic-gelato")
    assert.equal(store.inventory[0].sku, "flo-cbd-exo-hyb-gel")
    assert.deepEqual(store.variants.map((v) => v.sku), ["flo-cbd-exo-hyb-gel-qp", "flo-cbd-exo-hyb-gel-half", "flo-cbd-exo-hyb-gel-lb"])
    assert.ok(store.variants.every((v) => v.metadata.tier_key === "exotic"))
    assert.equal(store.prices.get("price_qp"), 400)
    assert.equal(qboItems[0].Sku, "flo-cbd-exo-hyb-gel")
    assert.equal(qboItems[0].Name, "Gelato · CBD Exotic")
    assert.deepEqual(qboItems[0].ParentRef, { value: "77" })
    assert.equal(store.settings.get("sku_renames"), undefined)
  })

  it("switching back restores the original and the map stays consistent", async () => {
    let c = container(store)
    await applyTierSwitch(c, await planTierSwitch(c, "prod_1", "classic"), by)
    c = container(store)
    await applyTierSwitch(c, await planTierSwitch(c, "prod_1", "exotic"), by)
    assert.equal(store.product.handle, "exotic-gelato")
    assert.deepEqual(store.product.metadata.previous_handles, ["classic-gelato"])
    assert.equal(store.inventory[0].sku, "flo-cbd-exo-hyb-gel")
    assert.equal(qboItems.filter((i) => i.Type !== "Category").length, 1)
    assert.equal(qboItems[0].Sku, "flo-cbd-exo-hyb-gel")
    const map = store.settings.get("sku_renames")
    assert.equal(currentSkuOf(map, "flo-cbd-exo-hyb-gel"), null, "the live SKU maps nowhere")
    assert.equal(currentSkuOf(map, "flo-cbd-cla-hyb-gel"), "flo-cbd-exo-hyb-gel")
  })
})

describe("sku renames", () => {
  it("follows chains and survives a loop", async () => {
    const s = makeStore()
    const c = container(s)
    await recordSkuRename(c, { from: "A", to: "B", product_id: "p", at: "" })
    await recordSkuRename(c, { from: "B", to: "C", product_id: "p", at: "" })
    let map = s.settings.get("sku_renames")
    assert.equal(currentSkuOf(map, "A"), "C")
    assert.equal(currentSkuOf(map, "B"), "C")
    assert.equal(currentSkuOf(map, "C"), null)
    await recordSkuRename(c, { from: "C", to: "A", product_id: "p", at: "" })
    map = s.settings.get("sku_renames")
    assert.equal(currentSkuOf(map, "A"), null)
    assert.equal(currentSkuOf(map, "B"), "A")
    assert.equal(currentSkuOf(map, "C"), "A")
  })
  it("renames only names that carry the tier", () => {
    assert.equal(renamedItemName("Gelato · Exotic", "Exotic", "Classic"), "Gelato · Classic")
    assert.equal(renamedItemName("Gelato · CBD Exotic", "Exotic", "Classic", "CBD"), "Gelato · CBD Classic")
    assert.equal(renamedItemName("Gelato", "Exotic", "Classic", "CBD"), "Gelato")
    assert.equal(renamedItemName("Exotic Gelato", "Exotic", "Classic", "CBD"), "Exotic Gelato")
  })
})
