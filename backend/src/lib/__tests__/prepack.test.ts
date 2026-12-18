/**
 * Pre-packed flower (lib/prepack.ts). Run like lib/cart-ideas/__tests__:
 * esbuild bundle with `@medusajs/framework/utils` aliased to a stub
 * (Modules, ContainerRegistrationKeys, QueryContext, model, MedusaService,
 * Module) and `--packages=external`, then `node --test`.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { billedFeePerUnit, buildMeta, checkSplit, prepackServiceLine, prepackSizes, pricingModeOf, readPrepackCosts, readPrepackMeta, readPrepackFees, readPrepackOwnerFees, type PrepackConfig, type PrepackMeta } from "../prepack"
import { billableItemsTotal, toInputUnits } from "../billable-quantities"

const FORMATS = [
  { id: "1g", label: "1g", weight_text: "1g" },
  { id: "3.5g", label: "3.5g", weight_text: "3.5g" },
  { id: "7g", label: "7g", weight_text: "7g" },
  { id: "14g", label: "14g", weight_text: "14g" },
  { id: "28g", label: "28g", weight_text: "28g" },
  { id: "qp", label: "QP", weight_text: "QP" },
  { id: "old", label: "2g", weight_text: "2g", archived: true },
]

describe("pack sizes and fees", () => {
  it("are the gram label formats; QP and archived ones are left out", () => {
    const sizes = prepackSizes(FORMATS, null)
    assert.deepEqual(sizes.map((s) => s.id), ["1g", "3.5g", "7g", "14g", "28g"])
  })
  it("start with the sample fees until saved, then use the saved ones", () => {
    assert.deepEqual(prepackSizes(FORMATS, null).map((s) => s.fee), [0.75, 1.25, 1.5, 2, 2.5])
    const saved = prepackSizes(FORMATS, { fees: { "3.5g": 1.4, "1g": 0 } })
    assert.equal(saved.find((s) => s.id === "3.5g")!.fee, 1.4)
    assert.equal(saved.find((s) => s.id === "1g")!.fee, 0)
    assert.equal(saved.find((s) => s.id === "7g")!.fee, 1.5)
  })
  it("ignore bad saved fees", () => {
    assert.deepEqual(readPrepackFees({ fees: { a: -1, b: "x", c: "2.005" } }), { c: 2.01 })
  })
  it("our cost per pack is separate from the fee, and blank means not set", () => {
    const saved = { fees: { "3.5g": 1.25 }, costs: { "3.5g": 0.6, "7g": "", "1g": null, x: -2 } }
    assert.deepEqual(readPrepackCosts(saved), { "3.5g": 0.6 })
    assert.deepEqual(readPrepackCosts({ fees: { "3.5g": 1.25 } }), {})
    /* The buyer-facing sizes carry the fee only. */
    assert.equal("cost" in prepackSizes(FORMATS, saved)[1], false)
  })
})

describe("Owner Stores fee", () => {
  /* The live settings on 2026-12-17, with Owner Stores fees copied from Our cost. */
  const LIVE = {
    fees: { "1g": 0.25, "3.5g": 0.17, "7g": 0.17, "14g": 0.27, "28g": 0.27 },
    owner_fees: { "1g": 0.13, "3.5g": 0.15, "7g": 0.15, "14g": 0.25, "28g": 0.25 },
    costs: { "1g": 0.13, "3.5g": 0.15, "7g": 0.15, "14g": 0.25, "28g": 0.25 },
  }
  it("Owner Stores buyers pay their own fee; every other mode pays the standard fee", () => {
    assert.deepEqual(prepackSizes(FORMATS, LIVE, "owner_stores").map((s) => s.fee), [0.13, 0.15, 0.15, 0.25, 0.25])
    for (const mode of [null, undefined, "default", "tier_2", "tier_3", "distro"]) {
      assert.deepEqual(prepackSizes(FORMATS, LIVE, mode).map((s) => s.fee), [0.25, 0.17, 0.17, 0.27, 0.27])
    }
  })
  it("a blank Owner Stores fee charges them the standard fee", () => {
    const partial = { fees: LIVE.fees, owner_fees: { "1g": 0.13, "7g": "", "14g": null } }
    assert.deepEqual(readPrepackOwnerFees(partial), { "1g": 0.13 })
    assert.deepEqual(prepackSizes(FORMATS, partial, "owner_stores").map((s) => s.fee), [0.13, 0.17, 0.17, 0.27, 0.27])
    assert.deepEqual(prepackSizes(FORMATS, { fees: LIVE.fees }, "owner_stores").map((s) => s.fee), [0.25, 0.17, 0.17, 0.27, 0.27])
  })
  it("the split's fee follows the buyer's mode (QP: 20 × 3.5g + 4 × 7g)", () => {
    const packs = { "3.5g": 20, "7g": 4 }
    const std = checkSplit({ sizes: prepackSizes(FORMATS, LIVE, "default") }, 113, packs)
    const own = checkSplit({ sizes: prepackSizes(FORMATS, LIVE, "owner_stores") }, 113, packs)
    assert.ok(!("message" in std) && !("message" in own))
    if ("message" in std || "message" in own) return
    assert.equal(std.fee, 4.08)
    assert.equal(own.fee, 3.6)
  })
  it("the mode is read from customer metadata", () => {
    assert.equal(pricingModeOf({ pricing_mode: "owner_stores" }), "owner_stores")
    assert.equal(pricingModeOf({}), null)
    assert.equal(pricingModeOf(null), null)
  })
})

describe("checking a split", () => {
  const config: PrepackConfig = { sizes: prepackSizes(FORMATS, null) }
  it("20 × 3.5g + 4 × 7g on a QP (113 g) = 98 g, 15 g bag, $31 fee", () => {
    const r = checkSplit(config, 113, { "3.5g": 20, "7g": 4 })
    assert.ok(r.ok)
    if (!r.ok) return
    assert.equal(r.used, 98)
    assert.equal(r.leftover, 15)
    assert.equal(r.fee, 31)
    assert.equal(r.usable, 113)
  })
  it("scales with the size: ½ LB 227 g, LB 454 g", () => {
    const half = checkSplit(config, 227, { "28g": 8 })
    assert.ok(half.ok && half.used === 224 && half.leftover === 3 && half.fee === 20)
    const lb = checkSplit(config, 454, { "28g": 16 })
    assert.ok(lb.ok && lb.used === 448 && lb.leftover === 6 && lb.fee === 40)
    assert.equal(checkSplit(config, 227, { "28g": 9 }).ok, false)
    assert.equal(checkSplit(config, 454, { "1g": 454 }).ok, true)
    assert.equal(checkSplit(config, 454, { "1g": 455 }).ok, false)
  })
  it("refuses more grams than the unit has, empty splits, fractions and unknown sizes", () => {
    assert.equal(checkSplit(config, 113, { "28g": 5 }).ok, false)
    assert.equal(checkSplit(config, 113, {}).ok, false)
    assert.equal(checkSplit(config, 113, { "1g": 0 }).ok, false)
    assert.equal(checkSplit(config, 113, { "1g": 1.5 }).ok, false)
    assert.equal(checkSplit(config, 113, { "1g": -1 }).ok, false)
    assert.equal(checkSplit(config, 113, { "2g": 1 }).ok, false)
    assert.equal(checkSplit(config, 113, null).ok, false)
    assert.equal(checkSplit(config, 113, [1, 2]).ok, false)
  })
  it("exactly full is fine", () => {
    const r = checkSplit(config, 113, { "1g": 113 })
    assert.ok(r.ok && r.leftover === 0 && r.fee === 84.75)
  })
  it("packs come back in size order with this size's fee", () => {
    const r = checkSplit(config, 113, { "7g": 1, "1g": 2 })
    assert.ok(r.ok)
    if (r.ok) assert.deepEqual(r.packs.map((p) => [p.id, p.count, p.fee]), [["1g", 2, 0.75], ["7g", 1, 1.5]])
  })
})

describe("line metadata", () => {
  it("round-trips through readPrepackMeta", () => {
    const config: PrepackConfig = { sizes: prepackSizes(FORMATS, null) }
    const r = checkSplit(config, 113, { "3.5g": 20, "7g": 4 })
    assert.ok(r.ok)
    if (!r.ok) return
    const meta = buildMeta(r, 650, 1, 113.4)
    assert.equal(meta.fee_per_unit, 31)
    assert.equal(meta.base_unit_price, 650)
    assert.equal(meta.net_grams, 113.4)
    assert.deepEqual(readPrepackMeta({ prepack: meta, mbs_idea: "pairs" }), meta)
    assert.equal(readPrepackMeta({}), null)
    assert.equal(readPrepackMeta({ prepack: { packs: "x" } }), null)
    assert.equal(readPrepackMeta(null), null)
  })
})

/* QuickBooks books a pre-packed line as flower (price minus the fee) plus
 * ONE "Pre-pack service" line for the whole invoice (owner, 2026-12-18). */
describe("billing a pre-packed line", () => {
  const config: PrepackConfig = { sizes: prepackSizes(FORMATS, null) }
  const ownerConfig: PrepackConfig = { sizes: prepackSizes(FORMATS, { fees: {}, owner_fees: { "1g": 0.31, "3.5g": 0.47 } }, "owner_stores") }
  const split = (cfg: PrepackConfig, grams: number, packs: Record<string, number>, base: number, pool = 1): PrepackMeta => {
    const r = checkSplit(cfg, grams, packs)
    assert.ok(r.ok)
    if (!r.ok) throw new Error("bad split")
    return buildMeta(r, base, pool, grams)
  }
  const round2 = (n: number) => Math.round(n * 100) / 100
  const cents = (n: number) => Math.round(n * 100)

  it("the fee in one unit's price, never more than an edited price", () => {
    const meta = split(config, 113, { "3.5g": 20, "7g": 4 }, 650)
    assert.equal(billedFeePerUnit(meta, 681), 31)
    assert.equal(billedFeePerUnit(meta, 20), 20)
    assert.equal(billedFeePerUnit(meta, 0), 0)
    assert.equal(billedFeePerUnit(null, 681), 0)
  })

  it("no pre-packed lines, no packing line", () => {
    assert.equal(prepackServiceLine([]), null)
    assert.equal(prepackServiceLine([{ meta: null, unitPrice: 350, quantity: 4 }]), null)
    const meta = split(config, 113, { "1g": 10 }, 350)
    assert.equal(prepackServiceLine([{ meta, unitPrice: 357.5, quantity: 0 }]), null)
  })

  it("one line for the whole invoice: every strain's fees, packs listed by size", () => {
    const a = split(config, 113, { "7g": 4, "3.5g": 20 }, 650)          // fee 31
    const b = split(config, 227, { "1g": 100, "28g": 4 }, 900, 2)       // fee 85
    const line = prepackServiceLine([
      { meta: a, unitPrice: 681, quantity: 3 },
      { meta: null, unitPrice: 350, quantity: 5 },
      { meta: b, unitPrice: 985, quantity: 2 },
    ])
    assert.ok(line)
    assert.equal(line!.amount, 31 * 3 + 85 * 2)
    assert.equal(line!.packs, 24 * 3 + 104 * 2)
    assert.equal(line!.description, "Pre-pack service · 280 packs: 200 × 1g, 60 × 3.5g, 12 × 7g, 8 × 28g")
  })

  it("one pack reads as one pack", () => {
    const meta = split(config, 113, { "28g": 1 }, 350)
    assert.equal(prepackServiceLine([{ meta, unitPrice: 352.5, quantity: 1 }])!.description, "Pre-pack service · 1 pack: 1 × 28g")
  })

  it("a price edited below the fee bills only what was charged", () => {
    const meta = split(config, 113, { "1g": 113 }, 350)                  // fee 84.75
    const line = prepackServiceLine([{ meta, unitPrice: 50, quantity: 2 }])
    assert.equal(line!.amount, 100)
  })

  it("flower lines + the packing line are the order's goods total, to the cent", () => {
    /* Every size (QP 1, ½ LB 2, LB 4 stock units; the QuickBooks item is
     * in lb = 4), standard and Owner Stores fees, odd-cent prices, several
     * quantities, with bulk lines mixed in. Amounts as QuickBooks stores
     * them: round2(qty × round2(rate)) per line. */
    const sizes = [
      { pool: 1, grams: 113, packs: { "1g": 54, "3.5g": 16, "7g": 0 } },
      { pool: 2, grams: 227, packs: { "1g": 11, "3.5g": 33, "14g": 7 } },
      { pool: 4, grams: 454, packs: { "1g": 7, "7g": 21, "28g": 10 } },
    ]
    const prices = [121.25, 266.12, 350, 599.99, 1064.48, 87.03]
    let cases = 0
    for (const cfg of [config, ownerConfig]) {
      for (let qty = 1; qty <= 7; qty++) {
        const billed: { unitPrice: number; billed: number; meta: PrepackMeta | null; pool: number }[] = []
        sizes.forEach((sz, i) => {
          const base = prices[(i + qty) % prices.length]
          const packs = Object.fromEntries(Object.entries(sz.packs).filter(([, n]) => n > 0))
          const meta = split(cfg, sz.grams, packs, base, sz.pool)
          billed.push({ unitPrice: round2(base + meta.fee_per_unit), billed: qty + i, meta, pool: sz.pool })
          billed.push({ unitPrice: prices[(i + qty + 2) % prices.length], billed: qty, meta: null, pool: sz.pool })
        })
        let invoiceCents = 0
        for (const l of billed) {
          const fee = billedFeePerUnit(l.meta, l.unitPrice)
          const { qty: q, unitPrice: rate } = toInputUnits(l.billed, l.unitPrice - fee, l.pool, 4)
          invoiceCents += cents(round2(q * round2(rate)))
        }
        const packing = prepackServiceLine(billed.map((l) => ({ meta: l.meta, unitPrice: l.unitPrice, quantity: l.billed })))
        assert.ok(packing)
        invoiceCents += cents(packing!.amount)
        const owed = billableItemsTotal(billed.map((l, i) => ({ id: String(i), ordered: l.billed, billed: l.billed, unitPrice: l.unitPrice })))
        assert.equal(invoiceCents, cents(owed), `qty ${qty}`)
        cases++
      }
    }
    assert.equal(cases, 14)
  })
})
