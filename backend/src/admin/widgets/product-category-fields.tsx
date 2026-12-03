import { defineWidgetConfig } from "@medusajs/admin-sdk"
import type { DetailWidgetProps, AdminProduct } from "@medusajs/framework/types"
import { Button, Container, Heading, Input, Label, Text, toast } from "@medusajs/ui"
import { useEffect, useState } from "react"

/**
 * Product detail widget: "Product details".
 *
 * 1. Formula (owner, 2026-12-02): the product's declared active
 *    ingredients, one row each (name, amount, unit), as printed on the
 *    pack. Saved on product.metadata.formula; the storefront product page
 *    shows it under "What's inside". Any product can have one.
 * 2. Category fields: the extra product fields defined by the product's
 *    categories (category Storefront display → "Extra product fields"),
 *    top-level category first; a lower category's field with the same
 *    key wins. Grouped as on the site ("Gummy", "Retail packaging"). A
 *    field the category fills for every product ("Same for all") shows
 *    that value as the placeholder; typing here overrides it for this
 *    product. Values live in product.metadata.custom_fields.
 *
 * Medusa replaces product metadata wholesale on update, so the save
 * re-reads it and changes only custom_fields and formula.
 */

type ProductField = { key: string; label: string; unit?: string; group?: string; value?: string }
type Cat = { id: string; parent_category_id: string | null; metadata: Record<string, unknown> | null }
type FormulaRow = { name: string; amount: string; unit: string }

function fieldsFor(categoryIds: string[], cats: Cat[]): ProductField[] {
  const byId = new Map(cats.map((c) => [c.id, c]))
  const pathOf = (id: string) => {
    const out: Cat[] = []
    for (let n = byId.get(id); n && out.length < 20; n = n.parent_category_id ? byId.get(n.parent_category_id) : undefined) out.unshift(n)
    return out
  }
  /* The deepest assignment's path, as on the storefront. */
  const path = categoryIds.map(pathOf).sort((a, b) => b.length - a.length)[0] ?? []
  const merged = new Map<string, ProductField>()
  for (const c of path) {
    const list = c.metadata?.productFields
    if (!Array.isArray(list)) continue
    for (const f of list) {
      if (f && typeof f.key === "string" && typeof f.label === "string") merged.set(f.key, f)
    }
  }
  return [...merged.values()]
}

function readFormula(v: unknown): FormulaRow[] {
  if (!Array.isArray(v)) return []
  return v
    .filter((r) => r && typeof r.name === "string")
    .map((r) => ({ name: String(r.name), amount: r.amount == null ? "" : String(r.amount), unit: r.unit == null ? "" : String(r.unit) }))
}

const ProductCategoryFieldsWidget = ({ data }: DetailWidgetProps<AdminProduct>) => {
  const [fields, setFields] = useState<ProductField[] | null>(null)
  const [values, setValues] = useState<Record<string, string>>({})
  const [formula, setFormula] = useState<FormulaRow[]>([])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let off = false
    Promise.all([
      fetch(`/admin/products/${data.id}?fields=categories.id,metadata`, { credentials: "include" }).then((r) => r.json()),
      fetch(`/admin/product-categories?limit=1000&fields=id,parent_category_id,metadata`, { credentials: "include" }).then((r) => r.json()),
    ])
      .then(([p, c]) => {
        if (off) return
        const ids = ((p.product?.categories ?? []) as { id: string }[]).map((x) => x.id)
        setFields(fieldsFor(ids, (c.product_categories ?? []) as Cat[]))
        const saved = (p.product?.metadata?.custom_fields ?? {}) as Record<string, unknown>
        setValues(Object.fromEntries(Object.entries(saved).map(([k, v]) => [k, v == null ? "" : String(v)])))
        setFormula(readFormula(p.product?.metadata?.formula))
      })
      .catch(() => { if (!off) setFields([]) })
    return () => { off = true }
  }, [data.id])

  if (!fields) return null

  const setRow = (i: number, patch: Partial<FormulaRow>) =>
    setFormula((rows) => rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))

  const save = async () => {
    setSaving(true)
    try {
      const cur = await fetch(`/admin/products/${data.id}?fields=metadata`, { credentials: "include", cache: "no-store" })
      const curJson = await cur.json()
      if (!cur.ok) throw new Error(curJson?.message ?? `HTTP ${cur.status}`)
      const metadata: Record<string, unknown> = { ...(curJson.product?.metadata ?? {}) }
      /* Keep values of fields no longer defined (a category may get the
       * field back); blank clears a value. */
      const custom: Record<string, string> = { ...((metadata.custom_fields ?? {}) as Record<string, string>) }
      for (const f of fields) {
        const v = (values[f.key] ?? "").trim()
        if (v) custom[f.key] = v
        else delete custom[f.key]
      }
      metadata.custom_fields = custom
      const rows = formula
        .map((r) => ({ name: r.name.trim(), amount: r.amount.trim(), unit: r.unit.trim() }))
        .filter((r) => r.name)
      if (rows.length) metadata.formula = rows
      else delete metadata.formula
      const res = await fetch(`/admin/products/${data.id}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ metadata }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.message ?? `HTTP ${res.status}`)
      toast.success("Product details saved", { description: "The site picks it up within a minute." })
    } catch (e: any) {
      toast.error("Couldn't save", { description: e?.message ?? "Network error" })
    } finally {
      setSaving(false)
    }
  }

  /* Fields in their groups, in definition order; ungrouped ones last. */
  const groups: { name: string; fields: ProductField[] }[] = []
  for (const f of fields) {
    const name = f.group?.trim() || "Other details"
    const g = groups.find((x) => x.name === name)
    if (g) g.fields.push(f)
    else groups.push({ name, fields: [f] })
  }

  return (
    <Container className="divide-y p-0">
      <div className="flex items-center justify-between px-6 py-4">
        <div>
          <Heading level="h2">Product details</Heading>
          <Text size="small" className="text-ui-fg-subtle">Formula and specifications shown on the product page.</Text>
        </div>
        <Button size="small" variant="secondary" disabled={saving} onClick={save}>{saving ? "Saving…" : "Save"}</Button>
      </div>

      <div className="flex flex-col gap-3 px-6 py-4">
        <div>
          <Text size="small" weight="plus">Formula</Text>
          <Text size="xsmall" className="text-ui-fg-subtle">Active ingredients per serving, as printed on the pack (e.g. CBG · 25 · mg). Shown under "What's inside". Leave empty for products without one.</Text>
        </div>
        {formula.map((r, i) => (
          <div key={i} className="flex items-center gap-2">
            <Input size="small" placeholder="Ingredient" value={r.name} onChange={(e) => setRow(i, { name: e.target.value })} />
            <Input size="small" placeholder="Amount" style={{ width: 90 }} value={r.amount} onChange={(e) => setRow(i, { amount: e.target.value })} />
            <Input size="small" placeholder="Unit" style={{ width: 70 }} value={r.unit} onChange={(e) => setRow(i, { unit: e.target.value })} />
            <Button size="small" variant="transparent" onClick={() => setFormula((rows) => rows.filter((_, j) => j !== i))}>Remove</Button>
          </div>
        ))}
        <div>
          <Button size="small" variant="secondary" onClick={() => setFormula((rows) => [...rows, { name: "", amount: "", unit: "mg" }])}>Add ingredient</Button>
        </div>
      </div>

      {groups.map((g) => (
        <div key={g.name} className="flex flex-col gap-3 px-6 py-4">
          <Text size="small" weight="plus">{g.name}</Text>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {g.fields.map((f) => (
              <div key={f.key} className="flex flex-col gap-1">
                <Label size="small" htmlFor={`cf-${f.key}`}>{f.label}{f.unit ? ` (${f.unit})` : ""}</Label>
                <Input id={`cf-${f.key}`} size="small" value={values[f.key] ?? ""}
                  placeholder={f.value ? `${f.value} (same for the line)` : undefined}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))} />
              </div>
            ))}
          </div>
        </div>
      ))}
    </Container>
  )
}

export const config = defineWidgetConfig({
  zone: "product.details.after",
})

export default ProductCategoryFieldsWidget
