/**
 * Tests for lib/tier-combine.ts ("Add to the existing one"). Same setup
 * as tier-switch.test.ts: fake container, fake QuickBooks on fetch;
 * bundle with `@medusajs/framework/utils` and `@medusajs/medusa/core-flows`
 * stubbed (the stub's deleteProductsWorkflow records the ids it gets).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import { __test } from "../tier-switch"
import { applyCombine, planCombine } from "../tier-combine"

const sizes = [
  { sizeKey: "qp", label: "QP", multiplier: 1 },
  { sizeKey: "half", label: "½", multiplier: 2 },
  { sizeKey: "lb", label: "LB", multiplier: 4 },
]
const profile: any = {
  key: "flower_cbd", displayName: "CBD Flower", parentCategoryName: "Flower", qboCategoryBranch: "CBD", pricingModel: "tier", variants: sizes,
  subcategories: [{ key: "classic", label: "Classic", medusaName: "Classic" }, { key: "exotic", label: "Exotic", medusaName: "Exotic" }],
}
const ctx: any = {
  profile, tierPrices: { classic: { qp: 300, half: 560, lb: 1050 }, exotic: { qp: 400, half: 760, lb: 1450 } }, shippingRates: null,
  subcategoryIds: { classic: "pcat_cla", exotic: "pcat_exo" }, subcategoryHandles: { classic: "cbd-classic", exotic: "cbd-exotic" }, enumRootHandle: "flower-cbd",
}
__test.profileFor = async (_c, _v, cats) => {
  const fromKey = Object.keys(ctx.subcategoryIds).find((k) => cats.includes(ctx.subcategoryIds[k]))
  return fromKey ? { profile, ctx, fromKey } : null
}

function product(id: string, tier: "classic" | "exotic", stocked: number, reserved: number, landed: string, attrs: any) {
  const ab = tier === "classic" ? "cla" : "exo"
  return {
    id, title: "Grape Jolly Rancher", handle: `${tier}-grape-jolly-rancher`, status: "published", metadata: {},
    categories: [{ id: tier === "classic" ? "pcat_cla" : "pcat_exo" }],
    inv: { id: `iitem_${id}`, sku: `flo-cbd-${ab}-hyb-gra-jol-ran`, metadata: { landed_per_qp: landed } },
    level: { location_id: "sloc_1", stocked_quantity: stocked, reserved_quantity: reserved },
    attrs: { id: `attr_${id}`, ...attrs },
    variants: sizes.map((s) => ({
      id: `${id}_${s.sizeKey}`, product_id: id, sku: `flo-cbd-${ab}-hyb-gra-jol-ran-${s.sizeKey}`, weight: null,
      metadata: { tier_key: tier, size_key: s.sizeKey, profile_key: "flower_cbd" },
      price_set: { id: `ps_${id}_${s.sizeKey}`, prices: [{ id: `price_${id}_${s.sizeKey}`, amount: 1, currency_code: "usd", price_list_id: null }] },
    })),
  }
}

let S: any, T: any, record: any, deleted: string[], deletedInv: string[], events: any[], qboItems: any[], bill: any, qboFail: boolean, failOn: string | null

function container() {
  const prods = () => [S, T].filter(Boolean)
  const shape = (p: any) => ({
    ...p,
    product_attributes: p.attrs,
    variants: p.variants.map((v: any) => ({ ...v, inventory_items: [{ inventory: { ...p.inv, location_levels: [{ ...p.level }] } }] })),
  })
  const services: Record<string, any> = {
    query: {
      async graph({ entity, filters }: any) {
        if (entity !== "product") throw new Error(entity)
        if (filters.id) {
          const ids = Array.isArray(filters.id) ? filters.id : [filters.id]
          return { data: prods().filter((p) => ids.includes(p.id) && !deleted.includes(p.id)).map(shape) }
        }
        return { data: prods().filter((p) => filters.handle.includes(p.handle) && !deleted.includes(p.id)) }
      },
    },
    product: {
      async listProductVariants(f: any) { return prods().flatMap((p) => p.variants.map((v: any) => ({ ...v, product: p }))).filter((v) => f.sku.includes(v.sku)) },
      async listProducts(f: any) { const p = prods().find((x) => x.id === f.id); return [{ id: p.id, metadata: p.metadata }] },
      async updateProducts(id: string, d: any) { if (failOn === "product") throw new Error("boom"); Object.assign(prods().find((x) => x.id === id), d) },
    },
    inventory: {
      async listInventoryItems(f: any) { return prods().filter((p) => p.inv.id === f.id || p.inv.sku === f.sku).map((p) => p.inv) },
      async updateInventoryLevels(list: any[]) { for (const l of list) prods().find((p) => p.inv.id === l.inventory_item_id).level.stocked_quantity = l.stocked_quantity },
      async updateInventoryItems(d: any) { Object.assign(prods().find((p) => p.inv.id === d.id).inv, d) },
      async softDeleteInventoryItems(ids: string[]) { deletedInv.push(...ids) },
    },
    mbsAttributesModuleService: { async updateProductAttributes(d: any) { const p = prods().find((x) => x.attrs.id === d.id); Object.assign(p.attrs, d) } },
    receiving_history: { async retrieveReceivingRecord(id: string) { if (id !== record.id) throw new Error("nf"); return JSON.parse(JSON.stringify(record)) } },
    qbo_connection: {
      async listQboConnections() { return [{ id: "c1", realm_id: "r1", environment: "production", access_token: "t", refresh_token: "r", access_expires_at: new Date(Date.now() + 3_600_000).toISOString() }] },
      async updateQboConnections() {},
    },
    pg_connection: {
      async raw(sqlText: string, b: any[]) {
        if (sqlText.startsWith("select line_results")) return { rows: [{ line_results: JSON.parse(JSON.stringify(record.line_results)) }] }
        if (sqlText.includes("jsonb_agg")) {
          if (failOn === "history") throw new Error("boom")
          const [src, pid, handle, inv, sku, tier, tierLabel, path, from] = b
          record.line_results = record.line_results.map((l: any) => l.productId === src
            ? { ...l, productId: pid, productHandle: handle, inventoryItemId: inv, baseSku: sku, tier, tierLabel, categoryPath: JSON.parse(path), combinedFrom: from } : l)
          return { rows: [] }
        }
        if (sqlText.startsWith("update receiving_record set line_results")) { record.line_results = JSON.parse(b[0]); return { rows: [] } }
        return { rows: [] }
      },
    },
    mbsSettingsModuleService: { async getSetting(_k: string, d: any = null) { return d }, async setSetting() {} },
    event_bus: { async emit(e: any) { events.push(e) } },
    logger: { info() {}, warn() {}, error() {} },
    workflow_delete: { ids: deleted },
  }
  return { resolve(k: string) { if (!(k in services)) throw new Error(`unexpected resolve ${k}`); return services[k] } }
}
;(globalThis as any).__deletedProducts = (ids: string[]) => { deleted.push(...ids) }

;(globalThis as any).fetch = async (url: string, init?: any) => {
  const headers = { get: () => null }
  const ok = (j: unknown) => ({ ok: true, status: 200, headers, json: async () => j, text: async () => JSON.stringify(j) })
  if (qboFail) return { ok: false, status: 503, headers, json: async () => ({}), text: async () => "down" }
  const u = new URL(url)
  if (u.pathname.endsWith("/query")) {
    const q = u.searchParams.get("query") ?? ""
    const sku = /Sku = '([^']*)'/.exec(q)?.[1]
    return ok({ QueryResponse: { Item: qboItems.filter((i) => i.Sku === sku) } })
  }
  if (/\/bill\/1946/.test(u.pathname)) return ok({ Bill: JSON.parse(JSON.stringify(bill)) })
  if (u.pathname.endsWith("/bill") && init?.method === "POST") {
    const body = JSON.parse(init.body)
    bill = { ...bill, Line: body.Line, SyncToken: String(Number(bill.SyncToken) + 1) }
    return ok({ Bill: bill })
  }
  throw new Error(`unexpected QBO call ${url}`)
}

beforeEach(() => {
  S = product("prod_cla", "classic", 12, 0, "190.0000", { coa_url: "https://coa/new.pdf", batch_id: "B-NEW", d9_percent: "0.2", cbd_percent: "18.1" })
  T = product("prod_exo", "exotic", 0, 0, "210.0000", { coa_url: "https://coa/old.pdf", batch_id: "B-OLD", d9_percent: "0.25", cbd_percent: null, strain_type: "hybrid" })
  record = {
    id: "rec_1", invoice_number: "20261210-110558851", qbo_bill_id: "1946",
    line_results: [
      { strainName: "Grape Jolly Rancher", tier: "classic", tierLabel: "Classic", productId: "prod_cla", productHandle: "classic-grape-jolly-rancher", inventoryItemId: "iitem_prod_cla", baseSku: "flo-cbd-cla-hyb-gra-jol-ran", qtyQps: 12, landedPerQp: 190, categoryPath: ["Flower", "CBD", "Classic"], qboBillId: "1946" },
      { strainName: "Blue Andeze", tier: "classic", tierLabel: "Classic", productId: "prod_ba", qtyQps: 12, landedPerQp: 120, categoryPath: ["Flower", "CBD", "Classic"] },
    ],
  }
  deleted = []; deletedInv = []; events = []; qboFail = false; failOn = null
  qboItems = [
    { Id: "301", SyncToken: "1", Name: "Grape Jolly Rancher · CBD Classic", Sku: "flo-cbd-cla-hyb-gra-jol-ran", Type: "Inventory" },
    { Id: "302", SyncToken: "1", Name: "Grape Jolly Rancher", Sku: "flo-cbd-exo-hyb-gra-jol-ran", Type: "Inventory" },
  ]
  bill = { Id: "1946", SyncToken: "4", TxnDate: "2026-12-10", VendorRef: { value: "56" }, Line: [
    { Id: "1", DetailType: "ItemBasedExpenseLineDetail", Amount: 570, ItemBasedExpenseLineDetail: { ItemRef: { value: "301", name: "Grape Jolly Rancher · CBD Classic" }, Qty: 3, UnitPrice: 190 } },
    { Id: "2", DetailType: "ItemBasedExpenseLineDetail", Amount: 360, ItemBasedExpenseLineDetail: { ItemRef: { value: "400", name: "Blue Andeze" }, Qty: 3, UnitPrice: 120 } },
  ] }
})

const by = { userId: "u1", name: "Sam Momin" }

describe("add to the existing one", () => {
  it("plans the stock, cost, lab data, receiving lines and Bill lines", async () => {
    const p = await planCombine(container(), "prod_cla", "exotic", "rec_1")
    assert.equal(p.target.id, "prod_exo")
    assert.equal(p.source.stocked, 12)
    assert.equal(p.landedAfter, 190, "target had no stock, so the cost is this receiving's")
    assert.deepEqual(Object.keys(p.attributes).sort(), ["batch_id", "cbd_percent", "coa_url", "d9_percent"])
    assert.deepEqual(p.categoryPath, ["Flower", "CBD", "Exotic"])
    assert.deepEqual(p.qbo, { status: "repoint", billId: "1946", sourceItemId: "301", lineIds: ["1"], target: { id: "302", name: "Grape Jolly Rancher" } })
  })

  it("does it: stock moves, the Bill line moves to the existing item, the source is retired", async () => {
    const c = container()
    const p = await planCombine(c, "prod_cla", "exotic", "rec_1")
    const r = await applyCombine(c, p, by)
    assert.equal(T.level.stocked_quantity, 12)
    assert.equal(S.level.stocked_quantity, 0)
    assert.equal(T.inv.metadata.landed_per_qp, "190.0000")
    assert.equal(T.attrs.coa_url, "https://coa/new.pdf")
    assert.equal(T.attrs.batch_id, "B-NEW")
    assert.equal(T.attrs.strain_type, "hybrid", "other attributes kept")
    assert.deepEqual(T.metadata.previous_handles, ["classic-grape-jolly-rancher"])
    const l = record.line_results[0]
    assert.deepEqual([l.productId, l.inventoryItemId, l.baseSku, l.tier, l.tierLabel], ["prod_exo", "iitem_prod_exo", "flo-cbd-exo-hyb-gra-jol-ran", "exotic", "Exotic"])
    assert.equal(record.line_results[1].productId, "prod_ba", "other lines untouched")
    assert.equal(bill.Line[0].ItemBasedExpenseLineDetail.ItemRef.value, "302")
    assert.equal(bill.Line[0].ItemBasedExpenseLineDetail.Qty, 3)
    assert.equal(bill.Line[0].Amount, 570)
    assert.equal(bill.Line[1].ItemBasedExpenseLineDetail.ItemRef.value, "400")
    assert.equal(qboItems.length, 2, "no new QBO item")
    assert.deepEqual(deleted, ["prod_cla"])
    assert.deepEqual(deletedInv, ["iitem_prod_cla"])
    assert.deepEqual(events, [{ name: "receiving.tier_changed", data: { profile_key: "flower_cbd", product_id: "prod_exo" } }])
    assert.match(r.note, /Bill 1946: 1 line\(s\) moved to "Grape Jolly Rancher"/)
  })

  it("refuses while open orders hold the source's stock", async () => {
    S.level.reserved_quantity = 2
    await assert.rejects(planCombine(container(), "prod_cla", "exotic", "rec_1"), /2 of "Grape Jolly Rancher"'s stock is reserved/)
  })

  it("changes nothing when QuickBooks refuses", async () => {
    const c = container()
    const p = await planCombine(c, "prod_cla", "exotic", "rec_1")
    qboFail = true
    await assert.rejects(applyCombine(c, p, by), /Nothing was changed/)
    assert.equal(S.level.stocked_quantity, 12)
    assert.equal(T.level.stocked_quantity, 0)
    assert.deepEqual(deleted, [])
  })

  it("undoes stock, cost, lab data and the Bill when a later step fails", async () => {
    const c = container()
    const p = await planCombine(c, "prod_cla", "exotic", "rec_1")
    failOn = "history"
    await assert.rejects(applyCombine(c, p, by), /failed and was undone/)
    assert.equal(S.level.stocked_quantity, 12)
    assert.equal(T.level.stocked_quantity, 0)
    assert.equal(T.inv.metadata.landed_per_qp, "210.0000")
    assert.equal(T.attrs.coa_url, "https://coa/old.pdf")
    assert.equal(T.attrs.cbd_percent, null)
    assert.deepEqual(T.metadata, {})
    assert.equal(record.line_results[0].productId, "prod_cla")
    assert.equal(bill.Line[0].ItemBasedExpenseLineDetail.ItemRef.value, "301")
    assert.deepEqual(deleted, [])
  })

  it("leaves QuickBooks alone when the Bill isn't pushed", async () => {
    record.qbo_bill_id = null
    const c = container()
    const p = await planCombine(c, "prod_cla", "exotic", "rec_1")
    assert.equal(p.qbo.status, "not-pushed")
    await applyCombine(c, p, by)
    assert.equal(bill.SyncToken, "4", "Bill untouched")
    assert.equal(record.line_results[0].baseSku, "flo-cbd-exo-hyb-gra-jol-ran", "the later push uses the existing item's SKU")
  })
})
