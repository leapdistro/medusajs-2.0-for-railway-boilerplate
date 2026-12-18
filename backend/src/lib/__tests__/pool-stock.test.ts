/**
 * Shared-stock check for carts (lib/pool-stock.ts). Run like the pre-pack
 * tests: esbuild bundle with `@medusajs/framework/utils` aliased to a stub
 * (Modules, ContainerRegistrationKeys) and `--packages=external`, then
 * `node --test`.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { cartStock, NEW_LINE, poolStock, shortCartMessage, shortLineMessage, withStockLocks, type Need } from "../pool-stock"

/* One strain: QP, ½ LB and LB all draw on stock item "pool" (QPs). */
const NEEDS = new Map<string, Need[]>([
  ["qp", [{ item: "pool", per: 1 }]],
  ["half", [{ item: "pool", per: 2 }]],
  ["lb", [{ item: "pool", per: 4 }]],
  ["box", [{ item: "boxes", per: 1 }]],
])
const line = (id: string, variant_id: string, quantity: number, size = variant_id.toUpperCase()) =>
  ({ id, variant_id, quantity, size, product: "Blue Dream" })

describe("what a cart needs against shared stock", () => {
  it("adds up every size of a strain (4 QP + 1 LB needs 8 QPs)", () => {
    const s = poolStock([line("a", "qp", 4), line("b", "lb", 1)], NEEDS, new Map([["pool", 6]]))
    assert.equal(s.ok, false)
    assert.deepEqual(s.pools, [{ item: "pool", available: 6, needed: 8 }])
    /* With the LB staying, 2 QP fit; with the 4 QP staying, no LB fits. */
    assert.deepEqual(s.lines.map((l) => [l.id, l.max, l.short, l.shared]), [["a", 2, true, true], ["b", 0, true, true]])
  })
  it("passes a cart that fits exactly, and caps each line at what's left", () => {
    const s = poolStock([line("a", "qp", 2), line("b", "lb", 1)], NEEDS, new Map([["pool", 6]]))
    assert.equal(s.ok, true)
    assert.deepEqual(s.lines.map((l) => [l.max, l.short]), [[2, false], [1, false]])
  })
  it("a lone line is capped by the shelf, in its own size", () => {
    const s = poolStock([line("a", "half", 4)], NEEDS, new Map([["pool", 7]]))
    assert.deepEqual([s.ok, s.lines[0].max, s.lines[0].short, s.lines[0].shared], [false, 3, true, false])
  })
  it("two lines of the same size (bulk + pre-packed) share the stock too", () => {
    const s = poolStock([line("a", "qp", 3), line("b", "qp", 3)], NEEDS, new Map([["pool", 5]]))
    assert.equal(s.ok, false)
    assert.deepEqual(s.lines.map((l) => [l.max, l.shared]), [[2, true], [2, true]])
  })
  it("other products don't count, and untracked lines have no cap", () => {
    const s = poolStock([line("a", "qp", 6), line("b", "box", 2), line("c", "free", 99)], NEEDS, new Map([["pool", 6], ["boxes", 2]]))
    assert.equal(s.ok, true)
    assert.deepEqual(s.lines.map((l) => l.max), [6, 2, null])
  })
  it("stock already below zero never gives a negative cap", () => {
    const s = poolStock([line("a", "qp", 1)], NEEDS, new Map([["pool", -1]]))
    assert.deepEqual([s.ok, s.lines[0].max, s.lines[0].short], [false, 0, true])
  })
  it("a stock item with no level counts as none", () => {
    assert.equal(poolStock([line("a", "qp", 1)], NEEDS, new Map()).ok, false)
  })
})

describe("messages", () => {
  const first = (lines: ReturnType<typeof line>[], stock: number) => poolStock(lines, NEEDS, new Map([["pool", stock]]))
  it("say how many are left, and when the cart itself holds the rest", () => {
    assert.equal(shortLineMessage(first([line("a", "qp", 9, "QP")], 6).lines[0]), "Only 6 QP left.")
    assert.equal(shortLineMessage(first([line("a", "qp", 4, "QP"), line("b", "lb", 1, "LB")], 6).lines[0]), "Only 2 QP left with what's already in your cart.")
    assert.equal(shortLineMessage(first([line("a", "qp", 4, "QP"), line("b", "lb", 1, "LB")], 6).lines[1]), "None left: the rest of this stock is already in your cart.")
    assert.equal(shortLineMessage(first([line("a", "qp", 1, "QP")], 0).lines[0]), "Sold out.")
  })
  it("leave a long size name out", () => {
    const s = poolStock([line("a", "box", 5, "Box of 30")], NEEDS, new Map([["boxes", 2]]))
    assert.equal(shortLineMessage(s.lines[0]), "Only 2 left.")
  })
  it("at checkout name the one line, or count several; short enough for the storefront", () => {
    assert.equal(shortCartMessage(first([line("a", "qp", 9, "QP")], 6)), "Blue Dream QP: only 6 left now. Lower it in your cart to place the order.")
    assert.equal(shortCartMessage(first([line("a", "qp", 1, "QP")], 0)), "Blue Dream QP just sold out. Remove it from your cart to place the order.")
    const two = shortCartMessage(first([line("a", "qp", 4, "QP"), line("b", "lb", 1, "LB")], 6))
    assert.equal(two, "2 items in your cart have less stock now. Update your cart to place the order.")
    assert.ok(two.length < 110)
  })
})

/* A fake Medusa container: one cart, three sizes on one stock item. */
function scope(stocked: number, reserved: number, items: any[], opts: { backorder?: boolean } = {}) {
  const variants = [
    { id: "v_qp", title: "QP", product: { title: "Blue Dream" }, manage_inventory: true, allow_backorder: !!opts.backorder, inventory_items: [{ inventory: { id: "iitem_1" }, required_quantity: 1 }] },
    { id: "v_lb", title: "LB", product: { title: "Blue Dream" }, manage_inventory: true, allow_backorder: false, inventory_items: [{ inventory: { id: "iitem_1" }, required_quantity: 4 }] },
    { id: "v_free", title: "Sample", product: { title: "Sticker" }, manage_inventory: false, inventory_items: [] },
  ]
  return {
    resolve: (key: string) => key === "query"
      ? { graph: async ({ entity, filters }: any) => entity === "cart"
          ? { data: filters.id === "cart_1" ? [{ id: "cart_1", completed_at: null, items }] : [] }
          : { data: variants.filter((v) => filters.id.includes(v.id)) } }
      : { listInventoryLevels: async () => [{ inventory_item_id: "iitem_1", stocked_quantity: stocked, reserved_quantity: reserved }] },
  }
}
const item = (id: string, variant_id: string, quantity: number) => ({ id, variant_id, quantity, variant_title: variant_id === "v_qp" ? "QP" : "LB", product_title: "Blue Dream" })

describe("reading a cart", () => {
  it("counts shelf minus what placed orders reserved", async () => {
    const s = await cartStock(scope(8, 2, [item("l1", "v_qp", 2), item("l2", "v_lb", 1)]), "cart_1")
    assert.deepEqual([s.ok, s.completed, s.pools[0].available, s.pools[0].needed], [true, false, 6, 6])
  })
  it("checks an add on top of the cart, as the line \"new\"", async () => {
    const s = await cartStock(scope(6, 0, [item("l1", "v_qp", 2), item("l2", "v_lb", 1)]), "cart_1", { kind: "add", variantId: "v_qp", quantity: 1 })
    const added = s.lines.find((l) => l.id === NEW_LINE)!
    assert.deepEqual([s.ok, added.short, added.max, added.size], [false, true, 0, "QP"])
  })
  it("checks a quantity change in place of the line's quantity", async () => {
    const up = await cartStock(scope(6, 0, [item("l1", "v_qp", 2), item("l2", "v_lb", 1)]), "cart_1", { kind: "set", lineId: "l1", quantity: 3 })
    assert.deepEqual([up.ok, up.lines[0].short, up.lines[0].max, up.was], [false, true, 2, 2])
    const down = await cartStock(scope(6, 0, [item("l1", "v_qp", 2), item("l2", "v_lb", 1)]), "cart_1", { kind: "set", lineId: "l1", quantity: 1 })
    assert.equal(down.ok, true)
  })
  it("checks a first add with no cart yet", async () => {
    const s = await cartStock(scope(3, 0, []), "", { kind: "add", variantId: "v_lb", quantity: 1 })
    assert.deepEqual([s.ok, s.lines[0].short, s.lines[0].max], [false, true, 0])
  })
  it("leaves untracked and backorder variants alone", async () => {
    const s = await cartStock(scope(1, 0, [item("l1", "v_qp", 50), item("l2", "v_free", 50)], { backorder: true }), "cart_1")
    assert.deepEqual([s.ok, s.lines.map((l) => l.max)], [true, [null, null]])
  })
})

describe("one checkout at a time per stock item", () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  it("queues jobs that share a key and runs others side by side", async () => {
    const log: string[] = []
    const job = (name: string, ms: number) => async () => { log.push(`${name}+`); await wait(ms); log.push(`${name}-`) }
    await Promise.all([
      withStockLocks(["a", "b"], job("one", 30)),
      withStockLocks(["b"], job("two", 5)),
      withStockLocks(["c"], job("three", 5)),
    ])
    /* "one" and "two" share key b: never inside each other, whichever went first. */
    const at = (e: string) => log.indexOf(e)
    assert.ok(at("one-") < at("two+") || at("two-") < at("one+"), log.join(" "))
    assert.ok(at("three+") < at("one-"), log.join(" "))
  })
  it("releases after a failure, and doesn't deadlock on crossed keys", async () => {
    await assert.rejects(withStockLocks(["a"], async () => { throw new Error("boom") }))
    const done: string[] = []
    await Promise.all([
      withStockLocks(["b", "a"], async () => { await wait(10); done.push("x") }),
      withStockLocks(["a", "b"], async () => { await wait(10); done.push("y") }),
    ])
    assert.deepEqual(done.sort(), ["x", "y"])
  })
  it("goes ahead when the wait runs out, and the queue still clears", async () => {
    const slow = withStockLocks(["k"], () => wait(120))
    const t = Date.now()
    await withStockLocks(["k"], async () => {}, 30)
    assert.ok(Date.now() - t < 100)
    await slow
    await withStockLocks(["k"], async () => {}, 30)
  })
})
