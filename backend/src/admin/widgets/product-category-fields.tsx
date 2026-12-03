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
 * 3. Display box photo (owner, 2026-12-03): a photo of the retail display
 *    box, saved on product.metadata.size_photo; the product page shows it
 *    beside the specifications in place of the box drawing, with the
 *    W / H / D lines. Best: the angled box with its background removed
 *    (Preview → Remove Background, front on the right, one side on the
 *    left). This panel trims the see-through margin before uploading and
 *    finds the box's corners from its outline (`findBoxMarks`), saved as
 *    metadata.size_photo_marks; the lines then follow the real edges. A
 *    photo with no see-through background gets no marks and must be a
 *    straight-on photo cropped to the box (lines around its frame).
 *
 * Medusa replaces product metadata wholesale on update, so the save
 * re-reads it and changes only custom_fields, formula and size_photo.
 */

type Marks = { aspect: number; tr: [number, number]; br: [number, number]; bottom: [number, number]; bl: [number, number] }

/* A background-removed photo: trims the see-through margin and finds the
 * box's silhouette corners (extremes of the opaque pixels: front top-right,
 * front bottom-right, the lowest point = front bottom-left, side
 * bottom-left), as fractions of the trimmed photo. Same method as the
 * script that set up the gummies. No see-through pixels → null. */
async function findBoxMarks(file: File): Promise<{ file: File; marks: Marks } | null> {
  if (file.type !== "image/png" && file.type !== "image/webp") return null
  const bmp = await createImageBitmap(file)
  const W = bmp.width, H = bmp.height
  const canvas = document.createElement("canvas")
  canvas.width = W; canvas.height = H
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) return null
  ctx.drawImage(bmp, 0, 0)
  const px = ctx.getImageData(0, 0, W, H).data
  let clear = 0
  for (let i = 3; i < px.length; i += 4 * 97) if (px[i] < 16) clear++
  if (clear < (W * H) / 97 / 50) return null              // under ~2% see-through: a plain photo
  const dirs: Record<"tr" | "br" | "bottom" | "bl", [number, number]> = { tr: [1, -0.35], br: [1, 0.35], bottom: [0, 1], bl: [-1, 0.35] }
  const best = Object.fromEntries(Object.keys(dirs).map((k) => [k, { s: -Infinity, x: 0, y: 0 }])) as Record<keyof typeof dirs, { s: number; x: number; y: number }>
  let minX = W, minY = H, maxX = -1, maxY = -1
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (px[(y * W + x) * 4 + 3] < 128) continue
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      for (const k of Object.keys(dirs) as (keyof typeof dirs)[]) {
        const s = x * dirs[k][0] + y * dirs[k][1]
        if (s > best[k].s) best[k] = { s, x, y }
      }
    }
  }
  if (maxX < 0) return null
  const cw = maxX - minX + 1, ch = maxY - minY + 1
  const out = document.createElement("canvas")
  out.width = cw; out.height = ch
  out.getContext("2d")!.drawImage(canvas, minX, minY, cw, ch, 0, 0, cw, ch)
  const blob: Blob | null = await new Promise((r) => out.toBlob(r, "image/png"))
  if (!blob) return null
  const f = (k: keyof typeof dirs): [number, number] => [+((best[k].x - minX) / cw).toFixed(4), +((best[k].y - minY) / ch).toFixed(4)]
  return {
    file: new File([blob], file.name.replace(/\.[a-z]+$/i, "") + "-box.png", { type: "image/png" }),
    marks: { aspect: +(cw / ch).toFixed(4), tr: f("tr"), br: f("br"), bottom: f("bottom"), bl: f("bl") },
  }
}

async function uploadImage(file: File): Promise<string> {
  const fd = new FormData()
  fd.append("files", file, file.name.replace(/[^A-Za-z0-9._-]+/g, "-") || "photo.jpg")
  const res = await fetch("/admin/uploads", { method: "POST", credentials: "include", body: fd })
  const json = await res.json().catch(() => ({}))
  const url = json?.files?.[0]?.url
  if (!res.ok || !url) throw new Error(json?.message ?? `Upload failed (${res.status})`)
  return url
}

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
  const [sizePhoto, setSizePhoto] = useState("")
  const [marks, setMarks] = useState<Marks | null>(null)
  const [uploading, setUploading] = useState(false)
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
        const photo = p.product?.metadata?.size_photo
        setSizePhoto(typeof photo === "string" ? photo : "")
        const m = p.product?.metadata?.size_photo_marks
        setMarks(m && typeof m === "object" ? (m as Marks) : null)
      })
      .catch(() => { if (!off) setFields([]) })
    return () => { off = true }
  }, [data.id])

  if (!fields) return null

  const upload = async (file: File | undefined) => {
    if (!file) return
    setUploading(true)
    try {
      const cut = await findBoxMarks(file).catch(() => null)
      setSizePhoto(await uploadImage(cut?.file ?? file))
      setMarks(cut?.marks ?? null)
      toast.info("Photo uploaded", {
        description: cut
          ? "Box corners found (blue dots). Save to show it on the product page."
          : "No see-through background, so the size lines go around the photo's frame. Save to show it.",
      })
    } catch (e: any) {
      toast.error("Couldn't upload", { description: e?.message ?? "Network error" })
    } finally {
      setUploading(false)
    }
  }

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
      if (sizePhoto.trim()) metadata.size_photo = sizePhoto.trim()
      else delete metadata.size_photo
      if (sizePhoto.trim() && marks) metadata.size_photo_marks = marks
      else delete metadata.size_photo_marks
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
          <Text size="small" className="text-ui-fg-subtle">Formula, specifications and display box photo shown on the product page.</Text>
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

      <div className="flex flex-col gap-3 px-6 py-4">
        <div>
          <Text size="small" weight="plus">Display box photo</Text>
          <Text size="xsmall" className="text-ui-fg-subtle">Photograph the box at an angle (front on the right, one side on the left), remove the background (Preview → Tools → Remove Background, then export as PNG) and upload it here: the margin is trimmed and the corners are found for you (blue dots), so the W / H / D lines follow the box's edges. A photo with a background must be straight-on and cropped to the box. Blank: the category's photo, else the drawing.</Text>
        </div>
        <div className="flex items-center gap-3">
          {sizePhoto ? (
            <div style={{ position: "relative", width: 96, height: 128, flex: "none", borderRadius: 6, border: "1px solid var(--border-base, #e5e7eb)", background: "#DCE8D7" }}>
              <img src={sizePhoto} alt="" style={{ position: "absolute", inset: 4, width: 86, height: 118, objectFit: "contain" }} />
              {marks ? (() => {
                /* The dots over the contained photo: same fit as objectFit contain. */
                const bw = 86, bh = 118
                const w = Math.min(bw, bh * marks.aspect), h = w / marks.aspect
                const ox = 4 + (bw - w) / 2, oy = 4 + (bh - h) / 2
                return (["tr", "br", "bottom", "bl"] as const).map((k) => (
                  <span key={k} title={k} style={{ position: "absolute", left: ox + marks[k][0] * w - 3, top: oy + marks[k][1] * h - 3, width: 6, height: 6, borderRadius: 3, background: "#0EA5E9", boxShadow: "0 0 0 1px #fff" }} />
                ))
              })() : null}
            </div>
          ) : (
            <div className="rounded-md border border-dashed border-ui-border-strong" style={{ width: 64, height: 96, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>
              <Text size="xsmall" className="text-ui-fg-muted">None</Text>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="small" variant="secondary" asChild disabled={uploading}>
              <label style={{ cursor: "pointer" }}>
                {uploading ? "Uploading…" : sizePhoto ? "Replace" : "Upload"}
                <input type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => { upload(e.target.files?.[0]); e.currentTarget.value = "" }} />
              </label>
            </Button>
            {sizePhoto ? <Button size="small" variant="transparent" onClick={() => { setSizePhoto(""); setMarks(null) }}>Remove</Button> : null}
          </div>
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
