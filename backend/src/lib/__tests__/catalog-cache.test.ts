/**
 * Tests for lib/catalog-cache.ts (stale-while-revalidate + warmer).
 * node:test with a fake PG connection. Run like lib/messages/__tests__:
 * esbuild-bundle with `@medusajs/framework/utils` stubbed, then
 * `node --test` the bundle.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import { __test, cachedCatalog, warm } from "../catalog-cache"

let dbFp = "A"
const pg = { raw: async (sql: string) => sql.includes("information_schema")
  ? { rows: [{ table_name: "image" }, { table_name: "price" }, { table_name: "product" }] }
  : { rows: [{ fp: dbFp }] } }
const scope = { resolve: () => pg }
const tick = () => new Promise((r) => setTimeout(r, 5))

function builder(label: string, opts: { ms?: number; fail?: boolean } = {}) {
  const b = { calls: 0, fn: async () => {
    b.calls++
    await new Promise((r) => setTimeout(r, opts.ms ?? 1))
    if (opts.fail) throw new Error("db down")
    return [{ v: `${label}${b.calls}` }]
  } }
  return b
}

beforeEach(() => { __test.reset(); dbFp = "A" })

describe("catalog cache", () => {
  it("first use waits for the build, then serves from memory", async () => {
    const b = builder("x")
    assert.deepEqual(await cachedCatalog("k", "A", b.fn), [{ v: "x1" }])
    assert.deepEqual(await cachedCatalog("k", "A", b.fn), [{ v: "x1" }])
    assert.equal(b.calls, 1)
  })

  it("catalog changed: serves the old copy at once and rebuilds behind it", async () => {
    const b = builder("x", { ms: 30 })
    await cachedCatalog("k", "A", b.fn)
    const t0 = Date.now()
    assert.deepEqual(await cachedCatalog("k", "B", b.fn), [{ v: "x1" }])
    assert.ok(Date.now() - t0 < 20, "did not wait for the rebuild")
    await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(await cachedCatalog("k", "B", b.fn), [{ v: "x2" }])
    assert.equal(b.calls, 2)
  })

  it("max age: stale copy served, one background build for many callers", async () => {
    const b = builder("x", { ms: 20 })
    await cachedCatalog("k", "A", b.fn)
    __test.entries.get("k")!.at -= 11 * 60_000
    const got = await Promise.all([1, 2, 3, 4, 5].map(() => cachedCatalog("k", "A", b.fn)))
    assert.ok(got.every((g) => g[0].v === "x1"))
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(b.calls, 2)
    assert.deepEqual(await cachedCatalog("k", "A", b.fn), [{ v: "x2" }])
  })

  it("older than an hour: waits for a fresh copy", async () => {
    const b = builder("x")
    await cachedCatalog("k", "A", b.fn)
    __test.entries.get("k")!.at -= 61 * 60_000
    assert.deepEqual(await cachedCatalog("k", "A", b.fn), [{ v: "x2" }])
  })

  it("a failed background build keeps the last good copy; first-use failure throws", async () => {
    const ok = builder("x")
    await cachedCatalog("k", "A", ok.fn)
    const bad = builder("y", { fail: true })
    assert.deepEqual(await cachedCatalog("k", "B", bad.fn), [{ v: "x1" }])
    await tick()
    assert.deepEqual(await cachedCatalog("k", "B", bad.fn), [{ v: "x1" }])
    assert.equal(__test.entries.get("k")!.fp, "A")
    await assert.rejects(cachedCatalog("other", "B", bad.fn), /db down/)
    const again = builder("z")
    assert.deepEqual(await cachedCatalog("other", "B", again.fn), [{ v: "z1" }])
  })

  it("keys are separate (pricing groups never share a copy)", async () => {
    await cachedCatalog("full:default", "A", builder("d").fn)
    await cachedCatalog("full:g1", "A", builder("g").fn)
    assert.deepEqual(await cachedCatalog("full:default", "A", builder("no").fn), [{ v: "d1" }])
    assert.deepEqual(await cachedCatalog("full:g1", "A", builder("no").fn), [{ v: "g1" }])
  })

  it("warmer rebuilds changed and expiring entries, leaves fresh ones, drops idle ones", async () => {
    const a = builder("a"), b = builder("b"), c = builder("c")
    await cachedCatalog("a", "A", a.fn)
    await cachedCatalog("b", "A", b.fn)
    await cachedCatalog("c", "A", c.fn)
    __test.setWarmScope(scope)
    __test.clearFingerprint()
    assert.deepEqual(await warm(), [], "nothing to do while fresh")
    __test.entries.get("b")!.at -= 9.5 * 60_000 // expires before the next tick
    __test.entries.get("c")!.usedAt -= 7 * 60 * 60_000 // not visited for 7h
    assert.deepEqual(await warm(), ["b"])
    assert.ok(!__test.entries.has("c"))
    dbFp = "B"; __test.clearFingerprint()
    assert.deepEqual((await warm()).sort(), ["a", "b"])
    assert.equal(a.calls, 2); assert.equal(b.calls, 3)
    assert.deepEqual(await cachedCatalog("a", "B", a.fn), [{ v: "a2" }])
  })
})
