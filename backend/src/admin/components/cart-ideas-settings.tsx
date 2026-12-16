import { Badge, Button, Checkbox, Input, Label, Switch, Text, toast } from "@medusajs/ui"
import { useEffect, useMemo, useState } from "react"

/**
 * MBS Settings → Cart ideas (`cart_ideas`): the cart page's "Ideas for
 * your store" (lib/cart-ideas). On/off, each tab, how many ideas a tab
 * shows, and products or categories never to suggest. Categories come
 * from Medusa; products are searched live.
 */
type Settings = {
  enabled: boolean
  tabs: { restock: boolean; pairs: boolean; fresh: boolean }
  perTab: number
  excludeProductIds: string[]
  excludeCategoryIds: string[]
}
type Cat = { id: string; name: string; parent_category_id: string | null; is_active?: boolean }
type Prod = { id: string; title: string }

const read = (v: any): Settings => ({
  enabled: v?.enabled !== false,
  tabs: { restock: v?.tabs?.restock !== false, pairs: v?.tabs?.pairs !== false, fresh: v?.tabs?.fresh !== false },
  perTab: Math.min(5, Math.max(1, Math.round(Number(v?.perTab)) || 3)),
  excludeProductIds: Array.isArray(v?.excludeProductIds) ? v.excludeProductIds : [],
  excludeCategoryIds: Array.isArray(v?.excludeCategoryIds) ? v.excludeCategoryIds : [],
})

const TABS: Array<{ key: keyof Settings["tabs"]; label: string; hint: string }> = [
  { key: "restock", label: "Restock", hint: "Products this store has ordered 3+ times that are due by its usual rhythm." },
  { key: "pairs", label: "Pairs well", hint: "What 5+ other stores buy with the cart's products (or its product lines), plus one category the store has never bought." },
  { key: "fresh", label: "New in", hint: "Products received since the store's last order, in the categories it buys." },
]

export function CartIdeasSettingsForm({ value, onSave }: { value: unknown; onSave: (v: Settings) => Promise<void> }) {
  const [s, setS] = useState<Settings>(() => read(value))
  const [cats, setCats] = useState<Cat[]>([])
  const [names, setNames] = useState<Record<string, string>>({})
  const [q, setQ] = useState("")
  const [found, setFound] = useState<Prod[]>([])
  const [saving, setSaving] = useState(false)
  useEffect(() => { setS(read(value)) }, [value])

  useEffect(() => {
    fetch("/admin/product-categories?limit=1000&fields=id,name,parent_category_id,is_active", { credentials: "include" })
      .then((r) => r.json()).then((j) => setCats(j.product_categories ?? [])).catch(() => setCats([]))
  }, [])
  useEffect(() => {
    const missing = s.excludeProductIds.filter((id) => !names[id])
    if (!missing.length) return
    fetch(`/admin/marketing/products?ids=${missing.join(",")}`, { credentials: "include" })
      .then((r) => r.json())
      .then((j) => setNames((p) => ({ ...p, ...Object.fromEntries((j.products ?? []).map((x: any) => [x.id, x.title])) })))
      .catch(() => {})
  }, [s.excludeProductIds.join(",")])
  useEffect(() => {
    if (q.trim().length < 2) { setFound([]); return }
    const t = setTimeout(() => {
      fetch(`/admin/marketing/products?q=${encodeURIComponent(q.trim())}`, { credentials: "include" })
        .then((r) => r.json()).then((j) => setFound((j.products ?? []).slice(0, 8).map((x: any) => ({ id: x.id, title: x.title })))).catch(() => setFound([]))
    }, 250)
    return () => clearTimeout(t)
  }, [q])

  /* Categories as an indented tree, top-level first. */
  const tree = useMemo(() => {
    const kids = new Map<string | null, Cat[]>()
    for (const c of cats) {
      const k = c.parent_category_id ?? null
      kids.set(k, [...(kids.get(k) ?? []), c])
    }
    const out: Array<Cat & { depth: number }> = []
    const walk = (parent: string | null, depth: number) => {
      for (const c of (kids.get(parent) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
        if (c.is_active === false) continue
        out.push({ ...c, depth }); walk(c.id, depth + 1)
      }
    }
    walk(null, 0)
    return out
  }, [cats])

  const toggleCat = (id: string) => setS((p) => ({
    ...p, excludeCategoryIds: p.excludeCategoryIds.includes(id) ? p.excludeCategoryIds.filter((x) => x !== id) : [...p.excludeCategoryIds, id],
  }))
  const addProduct = (x: Prod) => {
    setNames((p) => ({ ...p, [x.id]: x.title }))
    setS((p) => (p.excludeProductIds.includes(x.id) ? p : { ...p, excludeProductIds: [...p.excludeProductIds, x.id] }))
    setQ(""); setFound([])
  }

  const save = async () => {
    setSaving(true)
    try { await onSave(s); toast.success("Cart ideas saved") } catch (e: any) { toast.error(e?.message ?? "Save failed") } finally { setSaving(false) }
  }

  return (
    <div className="flex flex-col gap-6 max-w-2xl">
      <Text size="small" className="text-ui-fg-subtle">
        "Ideas for your store" on the cart page, under Continue to Checkout (a bubble above Checkout on phones). Approved buyers only, at their own prices; only products that are published, in stock and not already in the cart. A tab with nothing to show doesn't appear. Each category's own line for "Something you don't carry yet" is in the category's Storefront display → More settings → Cart idea line.
      </Text>
      <div className="flex items-center gap-3">
        <Switch id="ci-on" checked={s.enabled} onCheckedChange={(on) => setS((p) => ({ ...p, enabled: on }))} />
        <Label htmlFor="ci-on" weight="plus">Show ideas on the cart page</Label>
      </div>
      <div className="flex flex-col gap-3">
        <Label size="xsmall" weight="plus">Tabs</Label>
        {TABS.map((t) => (
          <div key={t.key} className="flex items-start gap-3">
            <Switch id={`ci-${t.key}`} checked={s.tabs[t.key]} disabled={!s.enabled}
              onCheckedChange={(on) => setS((p) => ({ ...p, tabs: { ...p.tabs, [t.key]: on } }))} />
            <div><Label htmlFor={`ci-${t.key}`} size="small">{t.label}</Label><Text size="xsmall" className="text-ui-fg-subtle">{t.hint}</Text></div>
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label size="xsmall" weight="plus">Ideas per tab</Label>
        <Input type="number" min={1} max={5} value={String(s.perTab)} className="w-24"
          onChange={(e) => setS((p) => ({ ...p, perTab: Math.min(5, Math.max(1, Math.round(Number(e.target.value)) || 1)) }))} />
      </div>
      <div className="flex flex-col gap-2">
        <Label size="xsmall" weight="plus">Never suggest these products</Label>
        <div className="flex flex-wrap gap-2">
          {s.excludeProductIds.map((id) => (
            <Badge key={id} size="small">
              {names[id] ?? id}
              <button type="button" className="ml-1" aria-label={`Allow ${names[id] ?? id} again`}
                onClick={() => setS((p) => ({ ...p, excludeProductIds: p.excludeProductIds.filter((x) => x !== id) }))}>×</button>
            </Badge>
          ))}
          {!s.excludeProductIds.length ? <Text size="small" className="text-ui-fg-muted">None.</Text> : null}
        </div>
        <Input placeholder="Search a product to leave out" value={q} onChange={(e) => setQ(e.target.value)} />
        {found.length ? (
          <div className="flex flex-col rounded-md border border-ui-border-base">
            {found.map((x) => (
              <button key={x.id} type="button" className="text-left px-3 py-2 hover:bg-ui-bg-base-hover" onClick={() => addProduct(x)}>
                <Text size="small">{x.title}</Text>
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <div className="flex flex-col gap-2">
        <Label size="xsmall" weight="plus">Never suggest from these categories</Label>
        <div className="flex flex-col gap-1.5">
          {tree.map((c) => (
            <div key={c.id} className="flex items-center gap-2" style={{ paddingLeft: c.depth * 20 }}>
              <Checkbox id={`ci-cat-${c.id}`} checked={s.excludeCategoryIds.includes(c.id)} onCheckedChange={() => toggleCat(c.id)} />
              <Label htmlFor={`ci-cat-${c.id}`} size="small">{c.name}</Label>
            </div>
          ))}
          {!tree.length ? <Text size="small" className="text-ui-fg-muted">Loading categories…</Text> : null}
        </div>
      </div>
      <div><Button onClick={save} isLoading={saving}>Save cart ideas</Button></div>
    </div>
  )
}
