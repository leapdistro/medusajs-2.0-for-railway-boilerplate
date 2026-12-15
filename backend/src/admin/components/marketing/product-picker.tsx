import { Badge, Button, Input, Label, Switch, Text } from "@medusajs/ui"
import { useEffect, useMemo, useState } from "react"
import { api, type PickerCatalog, type PickerProduct } from "./api"
import { Modal } from "./modal"

/** Most products one products block holds (owner, 2026-12-15). */
export const BLOCK_MAX = 24
const NEW_WINDOWS = [7, 14, 30]
const DAY = 86_400_000

const selectStyle = {
  height: 32, borderRadius: 6, padding: "0 8px", fontSize: 13, minWidth: 0,
  border: "1px solid var(--border-base, #e5e7eb)", background: "var(--bg-field, #fff)", color: "inherit",
} as const

const shortDate = (iso: string) => {
  /* A bare date ("2026-12-10") is the invoice's own day: read it as local
   * noon, or west of UTC it shows the day before. */
  const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso}T12:00:00` : iso)
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

/**
 * Pick products for a products block. Filters (category, sub-category,
 * brand, new, in stock) and their choices come from the live catalog
 * (`?view=picker`); "Select all" adds what the filters show, up to the
 * block's room. Picked order = order of ticking.
 */
export function ProductPicker({ selected, onDone, onClose }: {
  selected: string[]; onDone: (ids: string[]) => void; onClose: () => void
}) {
  const [data, setData] = useState<PickerCatalog | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<string[]>(selected)
  const [note, setNote] = useState<string | null>(null)
  const [q, setQ] = useState("")
  const [top, setTop] = useState("")
  const [sub, setSub] = useState("")
  const [brand, setBrand] = useState("")
  const [fresh, setFresh] = useState("") // "", "d:<days>" or "r:<receiving id>"
  const [inStockOnly, setInStockOnly] = useState(true)

  useEffect(() => {
    let cancelled = false
    api<PickerCatalog>("/admin/marketing/products?view=picker")
      .then((r) => { if (!cancelled) setData(r) })
      .catch((e) => { if (!cancelled) setError(e?.message || "Couldn't load products.") })
    return () => { cancelled = true }
  }, [])

  const cats = data?.categories ?? []
  const tops = cats.filter((c) => !c.parentId || !cats.some((x) => x.id === c.parentId))
  /* Every category below the chosen top-level one, labelled by its path
   * under it ("CBD › Exotic"). */
  const subs = useMemo(() => {
    if (!top) return []
    const byId = new Map(cats.map((c) => [c.id, c]))
    const out: Array<{ id: string; label: string; count: number }> = []
    for (const c of cats) {
      const path: string[] = []
      let node: typeof c | undefined = c
      let under = false
      for (let hops = 0; node && hops < 20; hops++) {
        if (node.id === top) { under = true; break }
        path.unshift(node.name)
        node = node.parentId ? byId.get(node.parentId) : undefined
      }
      if (under && path.length) out.push({ id: c.id, label: path.join(" › "), count: c.count })
    }
    return out.sort((a, b) => a.label.localeCompare(b.label))
  }, [cats, top])

  const receiving = fresh.startsWith("r:") ? data?.receivings.find((r) => r.id === fresh.slice(2)) : undefined
  const shown = useMemo(() => {
    if (!data) return []
    const needle = q.trim().toLowerCase()
    const brandNames = new Map(data.brands.map((b) => [b.handle, b.name]))
    const since = fresh.startsWith("d:") ? Date.now() - Number(fresh.slice(2)) * DAY : null
    const inReceiving = receiving ? new Set(receiving.productIds) : null
    return data.products.filter((p) => {
      if (inStockOnly && !p.inStock) return false
      if (top && !p.categoryIds.includes(sub || top)) return false
      if (brand && p.brand !== brand) return false
      if (since !== null && !(new Date(p.createdAt).getTime() >= since)) return false
      if (inReceiving && !inReceiving.has(p.id)) return false
      if (needle) {
        const hay = [p.title, p.badge, p.category, p.brand ? brandNames.get(p.brand) : ""].join(" ").toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })
  }, [data, q, top, sub, brand, fresh, receiving, inStockOnly])

  const full = picked.length >= BLOCK_MAX
  const toggle = (id: string) => {
    setNote(null)
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length >= BLOCK_MAX ? p : [...p, id]))
  }
  const unpickedShown = shown.filter((p) => !picked.includes(p.id))
  const pickedShown = shown.filter((p) => picked.includes(p.id))
  const selectAll = () => {
    const room = Math.max(0, BLOCK_MAX - picked.length)
    const add = unpickedShown.slice(0, room).map((p) => p.id)
    setPicked((p) => [...p, ...add])
    const left = unpickedShown.length - add.length
    setNote(left > 0 ? `Added ${add.length}. ${left} more match, but a products block holds ${BLOCK_MAX}.` : null)
  }
  const unselectShown = () => {
    const drop = new Set(pickedShown.map((p) => p.id))
    setPicked((p) => p.filter((id) => !drop.has(id)))
    setNote(null)
  }
  const filtered = !!(q || top || brand || fresh || !inStockOnly)
  const resetFilters = () => { setQ(""); setTop(""); setSub(""); setBrand(""); setFresh(""); setInStockOnly(true) }

  return (
    <Modal
      wide
      title="Add products"
      subtitle="Newest first. Prices in the email are each buyer's own; sold-out products are left out when it sends."
      onClose={onClose}
      footer={<>
        <Text size="small" className="text-ui-fg-subtle mr-auto self-center">
          {picked.length} of {BLOCK_MAX} selected
          {picked.length ? <> · <button type="button" className="underline" onClick={() => { setPicked([]); setNote(null) }}>Clear</button></> : null}
        </Text>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={() => onDone(picked)}>Done</Button>
      </>}
    >
      <Input placeholder="Search products" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <select aria-label="Category" style={selectStyle} value={top} onChange={(e) => { setTop(e.target.value); setSub("") }}>
          <option value="">All categories</option>
          {tops.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.count})</option>)}
        </select>
        {subs.length ? (
          <select aria-label="Sub-category" style={selectStyle} value={sub} onChange={(e) => setSub(e.target.value)}>
            <option value="">All sub-categories</option>
            {subs.map((c) => <option key={c.id} value={c.id}>{c.label} ({c.count})</option>)}
          </select>
        ) : null}
        {data?.brands.length ? (
          <select aria-label="Brand" style={selectStyle} value={brand} onChange={(e) => setBrand(e.target.value)}>
            <option value="">All brands</option>
            {data.brands.map((b) => <option key={b.handle} value={b.handle}>{b.name} ({b.count})</option>)}
          </select>
        ) : null}
        <select aria-label="New" style={{ ...selectStyle, maxWidth: 280 }} value={fresh} onChange={(e) => setFresh(e.target.value)}>
          <option value="">Added any time</option>
          {NEW_WINDOWS.map((d) => <option key={d} value={`d:${d}`}>New: last {d} days</option>)}
          {data?.receivings.length ? (
            <optgroup label="From a receiving">
              {data.receivings.map((r) => (
                <option key={r.id} value={`r:${r.id}`}>
                  {[shortDate(r.date), r.supplier, r.invoice && `#${r.invoice}`].filter(Boolean).join(" · ")} ({r.productIds.length})
                </option>
              ))}
            </optgroup>
          ) : null}
        </select>
        <div className="flex items-center gap-2" style={{ marginLeft: 4 }}>
          <Switch id="picker-in-stock" checked={inStockOnly} onCheckedChange={setInStockOnly} />
          <Label htmlFor="picker-in-stock" size="small">In stock only</Label>
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Text size="small" className="text-ui-fg-subtle">
          {data ? `${shown.length} product${shown.length === 1 ? "" : "s"}` : ""}
          {filtered ? <> · <button type="button" className="underline" onClick={resetFilters}>Reset filters</button></> : null}
        </Text>
        <div className="ml-auto flex gap-2">
          {pickedShown.length ? <Button size="small" variant="transparent" onClick={unselectShown}>Unselect these ({pickedShown.length})</Button> : null}
          <Button size="small" variant="secondary" onClick={selectAll} disabled={!unpickedShown.length || full}>
            Select all{unpickedShown.length && !full ? ` (${Math.min(unpickedShown.length, BLOCK_MAX - picked.length)})` : ""}
          </Button>
        </div>
      </div>
      {note || full ? (
        <Text size="small" className="mt-2 text-ui-fg-subtle">{note || `This block is full (${BLOCK_MAX}). Remove one to add another.`}</Text>
      ) : null}

      <div className="mt-3 grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))" }}>
        {error ? <Text size="small" className="text-ui-fg-error">{error}</Text> : null}
        {!data && !error ? <Text size="small" className="text-ui-fg-subtle">Loading…</Text> : null}
        {data && !shown.length ? <Text size="small" className="text-ui-fg-subtle">No products match.</Text> : null}
        {shown.map((p) => {
          const on = picked.includes(p.id)
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => toggle(p.id)}
              disabled={!on && full}
              className="text-left rounded-md overflow-hidden"
              style={{
                border: on ? "2px solid var(--fg-interactive, #3b82f6)" : "1px solid var(--border-base, #e5e7eb)",
                background: "var(--bg-base, #fff)", opacity: !on && full ? 0.5 : 1,
              }}
            >
              <div style={{ aspectRatio: "1 / 1", background: p.colors.surface, position: "relative" }}>
                {p.image ? <img src={p.image} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : null}
                {on ? (
                  <span style={{ position: "absolute", top: 6, right: 6, background: "#171B14", color: "#fff", borderRadius: 999, fontSize: 11, padding: "2px 7px" }}>
                    {picked.indexOf(p.id) + 1}
                  </span>
                ) : null}
              </div>
              <div className="p-2">
                <div className="flex items-center gap-1">
                  <span style={{ width: 8, height: 8, borderRadius: 99, background: p.colors.swatch, display: "inline-block" }} />
                  <Text size="xsmall" className="text-ui-fg-subtle truncate">{p.badge || p.category}</Text>
                </div>
                <Text size="small" weight="plus" className="mt-1" style={{ lineHeight: 1.25 }}>{p.title}</Text>
                {!p.inStock ? <Badge size="2xsmall" color="orange" className="mt-1">Sold out</Badge> : null}
              </div>
            </button>
          )
        })}
      </div>
    </Modal>
  )
}

/** Small thumbnails list inside the products block, with remove / move. */
export function PickedProducts({ ids, onChange }: { ids: string[]; onChange: (ids: string[]) => void }) {
  const [info, setInfo] = useState<Record<string, PickerProduct>>({})
  useEffect(() => {
    const missing = ids.filter((id) => !info[id])
    if (!missing.length) return
    api<{ products: PickerProduct[] }>(`/admin/marketing/products?ids=${missing.join(",")}`).then((r) => {
      setInfo((prev) => ({ ...prev, ...Object.fromEntries(r.products.map((p) => [p.id, p])) }))
    }).catch(() => {})
  }, [ids.join(",")])
  const move = (i: number, d: number) => {
    const j = i + d
    if (j < 0 || j >= ids.length) return
    const next = [...ids]; [next[i], next[j]] = [next[j], next[i]]; onChange(next)
  }
  if (!ids.length) return <Text size="small" className="text-ui-fg-muted">No products yet.</Text>
  return (
    <div className="flex flex-col gap-1">
      {ids.map((id, i) => {
        const p = info[id]
        return (
          <div key={id} className="flex items-center gap-2 rounded-md border border-ui-border-base px-2 py-1">
            <div style={{ width: 32, height: 32, borderRadius: 4, background: p?.colors.surface ?? "#eee", overflow: "hidden", flex: "0 0 auto" }}>
              {p?.image ? <img src={p.image} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : null}
            </div>
            <Text size="small" className="truncate" style={{ flex: 1 }}>{p?.title ?? id}</Text>
            {p && !p.inStock ? <Badge size="2xsmall" color="orange">Sold out</Badge> : null}
            <Button size="small" variant="transparent" onClick={() => move(i, -1)} disabled={i === 0}>↑</Button>
            <Button size="small" variant="transparent" onClick={() => move(i, 1)} disabled={i === ids.length - 1}>↓</Button>
            <Button size="small" variant="transparent" onClick={() => onChange(ids.filter((x) => x !== id))}>Remove</Button>
          </div>
        )
      })}
    </div>
  )
}
