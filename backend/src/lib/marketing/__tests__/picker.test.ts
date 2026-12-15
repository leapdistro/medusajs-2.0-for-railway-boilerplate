/**
 * Product picker data (lib/marketing/products.ts searchProducts /
 * pickerCatalog). Run like marketing.test.ts (utils stub with
 * ContainerRegistrationKeys.QUERY = "query" and a QueryContext function).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { pickerCatalog, searchProducts } from "../products"

const cats: Record<string, any> = {
  cat_flower: { id: "cat_flower", name: "Flower", handle: "flower", parent_category_id: null, metadata: { sortOrder: 1 } },
  cat_cbd: { id: "cat_cbd", name: "CBD", handle: "cbd", parent_category_id: "cat_flower", metadata: {} },
  cat_exotic: { id: "cat_exotic", name: "Exotic", handle: "exotic", parent_category_id: "cat_cbd", metadata: { accent: "tier-exotic", tier_key: "exotic" } },
  cat_gummies: { id: "cat_gummies", name: "Gummies", handle: "gummies", parent_category_id: null, metadata: { sortOrder: 2 } },
  cat_old: { id: "cat_old", name: "Old", handle: "old", parent_category_id: null, is_active: false, metadata: {} },
  cat_empty: { id: "cat_empty", name: "Empty", handle: "empty", parent_category_id: null, metadata: {} },
}

const product = (id: string, cat: string, stock: number, extra: any = {}) => ({
  id, title: `T ${id}`, handle: id, status: "published", thumbnail: null, images: [], created_at: extra.created_at ?? "2026-12-01T00:00:00Z",
  categories: [{ id: cat, handle: cats[cat].handle }],
  collection: extra.collection ?? null,
  /* The picker reads no prices: no calculated_price on any variant. */
  variants: [{ id: `v_${id}`, manage_inventory: true,
    inventory_items: [{ required_quantity: 1, inventory: { location_levels: [{ stocked_quantity: stock, reserved_quantity: 0 }] } }] }],
})

const products = [
  product("prod_aaaaaa1", "cat_exotic", 4),
  product("prod_aaaaaa2", "cat_exotic", 0),
  product("prod_aaaaaa3", "cat_gummies", 9, { collection: { handle: "acme", title: "Acme", metadata: {} } }),
  product("prod_aaaaaa4", "cat_old", 2),
]

function scope(records: any[] = []) {
  const query = {
    graph: async ({ entity, filters }: any) => {
      if (entity === "product_category") return { data: Object.values(cats) }
      const ids: string[] | undefined = filters?.id
      return { data: ids ? products.filter((p) => ids.includes(p.id)) : products }
    },
  }
  const history = { listReceivingRecords: async () => records }
  const services: Record<string, any> = { query, receiving_history: history }
  return { resolve: (k: string) => services[k] }
}

describe("picker stock", () => {
  it("reads stock without prices (every product read Sold out before 2026-12-15)", async () => {
    const list = await searchProducts(scope(), "", 40)
    const byId = Object.fromEntries(list.map((p) => [p.id, p.inStock]))
    assert.deepEqual(byId, { prod_aaaaaa1: true, prod_aaaaaa2: false, prod_aaaaaa3: true, prod_aaaaaa4: true })
  })
})

describe("picker catalog", () => {
  it("categories, brands and receivings come from the data", async () => {
    const c = await pickerCatalog(scope([
      { id: "rr_1", invoice_number: "INV-9", invoice_date: "2026-12-10", supplier: { name: "Farm" },
        line_results: [{ productId: "prod_aaaaaa1", action: "created" }, { productId: "prod_aaaaaa3", action: "restocked" },
          { productId: "prod_gone000", action: "created" }, { productId: "prod_aaaaaa2", action: "error" }] },
      { id: "rr_2", invoice_number: "INV-8", line_results: [{ productId: "prod_gone000", action: "created" }] },
    ]))
    /* Active categories holding a product, sorted by sortOrder; ancestors counted. */
    assert.deepEqual(c.categories.map((x) => [x.name, x.count]), [["Flower", 2], ["Gummies", 1], ["CBD", 2], ["Exotic", 2]])
    const p1 = c.products.find((p) => p.id === "prod_aaaaaa1")!
    assert.deepEqual(new Set(p1.categoryIds), new Set(["cat_flower", "cat_cbd", "cat_exotic"]))
    assert.deepEqual(c.brands, [{ handle: "acme", name: "Acme", count: 1 }])
    assert.equal(c.products.find((p) => p.id === "prod_aaaaaa3")!.brand, "acme")
    /* Only live products; receivings with none are dropped. */
    assert.deepEqual(c.receivings, [{ id: "rr_1", invoice: "INV-9", supplier: "Farm", date: "2026-12-10", productIds: ["prod_aaaaaa1", "prod_aaaaaa3"] }])
  })
})
