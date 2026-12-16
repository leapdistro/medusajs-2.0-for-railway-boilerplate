import { defineWidgetConfig } from "@medusajs/admin-sdk"
import type { DetailWidgetProps, AdminProductCategory } from "@medusajs/framework/types"
import { Button, Checkbox, Container, Heading, Input, Label, Select, Switch, Text, Textarea, toast } from "@medusajs/ui"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { StepBar, type Step } from "../components/marketing/step-bar"

/**
 * Category detail widget: "Storefront display".
 *
 * Edits the category.metadata keys the storefront reads for this
 * category (mbs-storefront src/lib/categories.ts). Owner, 2026-11-30
 * ("too confusing… make it look like our marketing"): short steps with
 * a progress bar and a live preview, showing only what applies to this
 * category:
 *   1 Tile & page: picture, colour, intro; tile line / retail value only
 *     when its parent has a home section (they show only there), coming
 *     soon only for a category shown as a tile (it has a parent).
 *   2 Home page: for a top-level category, one with sub-categories
 *     (their tiles make the section) or one already on the home page; not
 *     for a tier. A section shows only once it has tiles.
 *   3 Page banner: a wide picture under this category's page header
 *     (owner, 2026-12-01: the Gummies banner belongs on the Gummies page,
 *     not the home page), optional phone copy, link and description.
 *   4 Review: what changed, plus the rarely used settings under "More
 *     settings" (sort order, Google title, filter name, Shop All link,
 *     product card line, cannabinoid, labels, extra product fields).
 *
 * The preview is the storefront's own /preview/category page in a frame,
 * drawn with the real tile, page header and home section components from
 * the unsaved form (postMessage; that page only listens to this admin's
 * origin). Changes are kept across steps and saved together.
 *
 * Medusa replaces a category's metadata wholesale on update, so the
 * save re-reads the current metadata and changes only these keys;
 * other keys (tier_key, variants, homeEyebrow…) are kept.
 */

/* Tile colours the storefront has styles for (globals.css). */
const ACCENTS: { value: string; label: string }[] = [
  { value: "tier-classic", label: "Classic tier (grey)" },
  { value: "tier-exotic", label: "Exotic tier (green)" },
  { value: "tier-super", label: "Super tier (red)" },
  { value: "tier-snow", label: "Snowcaps tier (pink)" },
  { value: "tier-rapper", label: "Rapper tier (purple)" },
  { value: "accent-red", label: "Red" },
  { value: "accent-purple", label: "Purple" },
  { value: "accent-copper", label: "Copper" },
]
const NONE = "__none"

/* Product cannabinoid. The storefront picks the % field, filter and
 * label rows from it. */
const CANNABINOIDS: { value: string; label: string }[] = [
  { value: "cbd", label: "CBD" },
  { value: "cbg", label: "CBG" },
  { value: "thc-a", label: "THC-A" },
  { value: "thc-p", label: "THC-P" },
  { value: "d9", label: "D9 (else CBD, else CBG)" },
]

/* Every text/number key this panel manages, with its label (also used in
 * the Save step's "what changes" list). */
const LABELS: Record<string, string> = {
  tileImage: "Picture",
  tileMeta: "Tile line",
  tileRetail: "Retail value",
  intro: "Intro",
  homeOrder: "Home page position",
  homeTitle: "Section title",
  homeTitleAccent: "Highlighted word",
  homeSubtitle: "Subtitle",
  homePriceUnit: "Price unit",
  banner: "Banner",
  bannerPhone: "Phone banner",
  bannerHref: "Banner link",
  bannerAlt: "Banner description",
  collectionImage: "Collection picture",
  sizePhoto: "Display box photo",
  sortOrder: "Sort order",
  filterLabel: "Filter name",
  seoTitle: "Google title",
  productMeta: "Product card line",
  potencyUnit: "Potency unit",
  productNoun: "Product noun",
  suggestionLine: "Cart idea line",
  railSameSub: "Same-line section subtitle",
  railLevelUpSub: "Level-up section subtitle",
  railExpandSub: "Other-categories section subtitle",
  detailFocus: "Close-up of the main photo",
  detailNote: "Close-up note",
  boxNotes: "Display box notes",
  homeShopAllHref: "Shop All link",
}
const OTHER_LABELS: Record<string, string> = {
  accent: "Colour", comingSoon: "Coming soon", ownPage: "Own page", cannabinoid: "Cannabinoid", badge: "Card badge", marginUnit: "Margin calculator", labels: "Shelf labels", productFields: "Extra product fields",
}
const TEXT_KEYS = Object.keys(LABELS)
const NUMBER_KEYS = new Set(["homeOrder", "sortOrder"])
const PICTURE_KEYS = new Set(["tileImage", "banner", "bannerPhone", "collectionImage", "sizePhoto"])
/* The banner used to sit in the home section under homeBanner* (2026-11-29).
 * It's read into banner* when the category has none yet, and the old keys
 * are dropped on the next save. */
const OLD_BANNER: [string, string][] = [["banner", "homeBanner"], ["bannerPhone", "homeBannerPhone"], ["bannerHref", "homeBannerHref"], ["bannerAlt", "homeBannerAlt"]]

type Form = Record<string, string> & { accent: string; cannabinoid: string; badge: string; marginUnit: string }
type Labels = "inherit" | "yes" | "no"
/* Extra product fields this category adds (e.g. "mg per piece" for
 * edibles). Products below fill them in on their own page; the key is
 * fixed when a field is added, so renaming the label keeps values. */
/* `group` heads the product page's specification column it sits in
 * ("Gummy", "Retail packaging"); `value` is the same for every product
 * below (pouch size), a product's own value still wins (owner, 2026-12-02). */
type ProductField = { key: string; label: string; unit?: string; group?: string; value?: string; /** added since the last save: key follows the name */ fresh?: boolean }
type State = { form: Form; comingSoon: boolean; ownPage: boolean; labels: Labels; fields: ProductField[] }
type Cat = {
  id: string; name: string; handle: string; parent_category_id: string | null
  metadata: Record<string, unknown> | null; rank?: number | null; is_active?: boolean; is_internal?: boolean
}

function readFields(v: unknown): ProductField[] {
  if (!Array.isArray(v)) return []
  return v
    .filter((f) => f && typeof f.key === "string" && typeof f.label === "string")
    .map((f) => ({
      key: f.key, label: f.label,
      ...(typeof f.unit === "string" && f.unit ? { unit: f.unit } : {}),
      ...(typeof f.group === "string" && f.group ? { group: f.group } : {}),
      ...(typeof f.value === "string" && f.value ? { value: f.value } : {}),
    }))
}

const slug = (s: string) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "")

function stateFrom(meta: Record<string, unknown> | null | undefined): State {
  const m = meta ?? {}
  const form: Form = {
    accent: typeof m.accent === "string" && m.accent ? m.accent : NONE,
    cannabinoid: typeof m.cannabinoid === "string" && m.cannabinoid ? m.cannabinoid : NONE,
    badge: m.badge === "thc" ? "thc" : NONE,
    marginUnit: m.marginUnit === "piece" ? "piece" : NONE,
  }
  for (const k of TEXT_KEYS) form[k] = m[k] == null ? "" : String(m[k])
  if (!form.banner && typeof m.homeBanner === "string" && m.homeBanner) {
    for (const [k, old] of OLD_BANNER) form[k] = m[old] == null ? "" : String(m[old])
  }
  return {
    form,
    comingSoon: m.comingSoon === true,
    ownPage: m.ownPage !== false,
    labels: m.labels === true ? "yes" : m.labels === false ? "no" : "inherit",
    fields: readFields(m.productFields),
  }
}

/* The state written onto a metadata object (the save, and the preview's
 * draft). Only this panel's keys change. */
function applyState(base: Record<string, unknown>, s: State): Record<string, unknown> {
  const metadata: Record<string, unknown> = { ...base }
  for (const [, old] of OLD_BANNER) delete metadata[old]
  for (const k of TEXT_KEYS) {
    const v = s.form[k].trim()
    if (!v || (NUMBER_KEYS.has(k) && !Number.isFinite(Number(v)))) delete metadata[k]
    else metadata[k] = NUMBER_KEYS.has(k) ? Number(v) : v
  }
  if (s.form.accent === NONE) delete metadata.accent
  else metadata.accent = s.form.accent
  if (s.comingSoon) metadata.comingSoon = true
  else delete metadata.comingSoon
  /* Own page off (owner, 2026-12-02: Rainbow): its address redirects to
   * the parent page; menus, tiles and breadcrumbs skip it. */
  if (s.ownPage) delete metadata.ownPage
  else metadata.ownPage = false
  if (s.form.cannabinoid === NONE) delete metadata.cannabinoid
  else metadata.cannabinoid = s.form.cannabinoid
  if (s.form.badge === NONE) delete metadata.badge
  else metadata.badge = s.form.badge
  if (s.form.marginUnit === NONE) delete metadata.marginUnit
  else metadata.marginUnit = s.form.marginUnit
  if (s.labels === "inherit") delete metadata.labels
  else metadata.labels = s.labels === "yes"
  const clean = s.fields.map((f) => ({
    key: f.key, label: f.label.trim(),
    ...(f.unit?.trim() ? { unit: f.unit.trim() } : {}),
    ...(f.group?.trim() ? { group: f.group.trim() } : {}),
    ...(f.value?.trim() ? { value: f.value.trim() } : {}),
  }))
  if (clean.length > 0) metadata.productFields = clean
  else delete metadata.productFields
  return metadata
}

async function uploadImage(file: File): Promise<string> {
  const fd = new FormData()
  fd.append("files", file, file.name.replace(/[^A-Za-z0-9._-]+/g, "-") || "picture.jpg")
  const res = await fetch("/admin/uploads", { method: "POST", credentials: "include", body: fd })
  const json = await res.json().catch(() => ({}))
  const url = json?.files?.[0]?.url
  if (!res.ok || !url) throw new Error(json?.message ?? `Upload failed (${res.status})`)
  return url
}

const DESKTOP_W = 1280
const PHONE_W = 390

/* The storefront's /preview/category page in a frame, scaled to fit. */
function LivePreview({ storefront, payload }: { storefront: string | null; payload: unknown }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const [device, setDevice] = useState<"desktop" | "phone">("desktop")
  const [width, setWidth] = useState(600)
  const [height, setHeight] = useState(600)
  /* Bumped each time the page in the frame says it's ready (first load or
   * a reload), so the draft is sent again. 0 = not ready yet. */
  const [readyTick, setReadyTick] = useState(0)
  const origin = useMemo(() => { try { return storefront ? new URL(storefront).origin : null } catch { return null } }, [storefront])

  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== origin || e.source !== frame.current?.contentWindow) return
      if (e.data?.type === "mbs-preview-ready") setReadyTick((n) => n + 1)
      if (e.data?.type === "mbs-preview-height" && Number.isFinite(e.data.height)) setHeight(Math.max(200, e.data.height))
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [origin])

  /* The draft goes over shortly after typing stops, and again on ready. */
  useEffect(() => {
    if (!readyTick || !origin || !payload) return
    const t = setTimeout(() => frame.current?.contentWindow?.postMessage(payload, origin), 150)
    return () => clearTimeout(t)
  }, [payload, origin, readyTick])

  const frameW = device === "desktop" ? DESKTOP_W : PHONE_W
  const scale = Math.min(1, width / frameW)

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <Text size="small" weight="plus">Preview</Text>
        <div className="flex gap-1">
          {(["desktop", "phone"] as const).map((d) => (
            <Button key={d} size="small" variant={device === d ? "secondary" : "transparent"} onClick={() => setDevice(d)}>
              {d === "desktop" ? "Desktop" : "Phone"}
            </Button>
          ))}
        </div>
      </div>
      <div ref={box} style={{ width: "100%" }}>
        {storefront ? (
          <div style={{ width: frameW * scale, height: height * scale, overflow: "hidden", borderRadius: 8, border: "1px solid var(--border-base, #e5e7eb)", background: "#FFF9ED", margin: device === "phone" ? "0 auto" : undefined }}>
            <iframe
              ref={frame}
              title="Storefront preview"
              src={`${storefront}/preview/category`}
              style={{ width: frameW, height, border: 0, transform: `scale(${scale})`, transformOrigin: "0 0", display: "block" }}
            />
          </div>
        ) : (
          <Text size="small" className="text-ui-fg-subtle">Loading preview…</Text>
        )}
      </div>
      <Text size="xsmall" className="text-ui-fg-muted">Unsaved changes show here straight away. Prices show as $••• in the preview.</Text>
    </div>
  )
}

const CategoryStorefrontDisplayWidget = ({ data }: DetailWidgetProps<AdminProductCategory>) => {
  const [saved, setSaved] = useState<State>(() => stateFrom(data.metadata as Record<string, unknown> | null))
  const [state, setState] = useState<State>(saved)
  const [cats, setCats] = useState<Cat[] | null>(null)
  const [storefront, setStorefront] = useState<string | null>(null)
  const [step, setStep] = useState(0)
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState<string | null>(null)
  const [wide, setWide] = useState(true)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const s = stateFrom(data.metadata as Record<string, unknown> | null)
    setSaved(s)
    setState(s)
    setStep(0)
  }, [data.id])

  useEffect(() => {
    fetch("/admin/product-categories?limit=1000&fields=id,name,handle,parent_category_id,metadata,rank,is_active,is_internal", { credentials: "include" })
      .then((r) => r.json())
      .then((j) => setCats(j.product_categories ?? []))
      .catch(() => setCats([]))
    fetch("/admin/mbs/storefront", { credentials: "include" })
      .then((r) => r.json())
      .then((j) => setStorefront(typeof j.url === "string" ? j.url : null))
      .catch(() => setStorefront(null))
  }, [data.id])

  /* Form beside the preview when there's room; stacked otherwise. */
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setWide(el.clientWidth >= 980))
    ro.observe(el)
    setWide(el.clientWidth >= 980)
    return () => ro.disconnect()
  }, [])

  const byId = useMemo(() => new Map((cats ?? []).map((c) => [c.id, c])), [cats])
  const hasChildren = (cats ?? []).some((c) => c.parent_category_id === data.id)
  const parent = data.parent_category_id ? byId.get(data.parent_category_id) ?? null : null
  let top: Cat | null = byId.get(data.id) ?? null
  while (top?.parent_category_id && byId.get(top.parent_category_id)) top = byId.get(top.parent_category_id)!
  const parentOnHome = typeof parent?.metadata?.homeOrder === "number"
  const onHome = state.form.homeOrder.trim() !== ""

  const steps: (Step & { id: "tile" | "home" | "banner" | "save" })[] = [
    { id: "tile", key: "tile", label: "Tile & page" },
    ...(hasChildren || !parent || saved.form.homeOrder ? [{ id: "home" as const, key: "home", label: "Home page" }] : []),
    { id: "banner", key: "banner", label: "Page banner" },
    { id: "save", key: "save", label: "Review" },
  ]
  const at = Math.min(step, steps.length - 1)
  const current = steps[at].id

  const set = (key: string, value: string) => setState((s) => ({ ...s, form: { ...s.form, [key]: value } }))
  const setField = (i: number, patch: Partial<ProductField>) =>
    setState((s) => ({ ...s, fields: s.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) }))

  const fieldKeys = state.fields.map((f) => f.key)
  const badFields = state.fields.some((f) => !f.label.trim() || !f.key) || new Set(fieldKeys).size !== fieldKeys.length
  const bad = [...NUMBER_KEYS].filter((k) => state.form[k].trim() && !Number.isFinite(Number(state.form[k])))
  const blocked = bad.length > 0 || badFields

  /* What changed since the last save, for the Save step and the button. */
  const savedMeta = applyState({}, saved)
  const draftMeta = applyState({}, state)
  const show = (v: unknown) =>
    v == null || v === "" ? "blank"
    : typeof v === "boolean" ? (v ? "yes" : "no")
    : Array.isArray(v) ? `${v.length} field${v.length === 1 ? "" : "s"}`
    : String(v)
  const changes: { key: string; label: string; before: string; after: string }[] = []
  for (const k of new Set([...Object.keys(savedMeta), ...Object.keys(draftMeta)])) {
    if (JSON.stringify(savedMeta[k]) === JSON.stringify(draftMeta[k])) continue
    const label = LABELS[k] ?? OTHER_LABELS[k] ?? k
    /* Pictures: say what happened, not the long file address. */
    if (PICTURE_KEYS.has(k)) {
      changes.push({ key: k, label, before: savedMeta[k] ? "picture" : "none", after: draftMeta[k] ? (savedMeta[k] ? "new picture" : "picture added") : "removed" })
      continue
    }
    changes.push({ key: k, label, before: show(savedMeta[k]), after: show(draftMeta[k]) })
  }
  const dirty = changes.length > 0

  /* The preview's category list: what the storefront shows (active,
   * public), with this category's unsaved metadata. */
  const view = current === "tile" || current === "banner" ? "page" : current === "home" ? "home" : hasChildren || onHome ? "all" : "page"
  const payload = useMemo(() => {
    if (!cats) return null
    const list = cats
      .filter((c) => c.id === data.id || (c.is_active !== false && c.is_internal !== true))
      .map((c) => ({
        id: c.id, name: c.name, handle: c.handle, parent_category_id: c.parent_category_id, rank: c.rank ?? 0,
        metadata: c.id === data.id ? applyState((c.metadata ?? {}) as Record<string, unknown>, state) : c.metadata,
      }))
    return { type: "mbs-category-preview", categories: list, id: data.id, view }
  }, [cats, state, data.id, view])

  const upload = async (key: string, file: File | undefined) => {
    if (!file) return
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { toast.error("Use a JPEG, PNG or WebP picture."); return }
    setUploading(key)
    try {
      set(key, await uploadImage(file))
    } catch (e: any) {
      toast.error("Upload failed", { description: e?.message ?? "Network error" })
    } finally {
      setUploading(null)
    }
  }

  const save = useCallback(async () => {
    if (blocked) return
    setSaving(true)
    try {
      /* Fresh read, so keys saved elsewhere since the page loaded survive. */
      const cur = await fetch(`/admin/product-categories/${data.id}?fields=metadata`, { credentials: "include", cache: "no-store" })
      const curJson = await cur.json()
      if (!cur.ok) throw new Error(curJson?.message ?? `HTTP ${cur.status}`)
      const metadata = applyState({ ...(curJson.product_category?.metadata ?? {}) }, state)
      const res = await fetch(`/admin/product-categories/${data.id}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ metadata }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.message ?? `HTTP ${res.status}`)
      const next = { ...state, fields: state.fields.map(({ fresh: _fresh, ...f }) => f) }
      setState(next)
      setSaved(next)
      setCats((cs) => cs?.map((c) => (c.id === data.id ? { ...c, metadata } : c)) ?? cs)
      toast.success("Storefront display saved", { description: "The site picks it up within a minute." })
    } catch (e: any) {
      toast.error("Couldn't save", { description: e?.message ?? "Network error" })
    } finally {
      setSaving(false)
    }
  }, [blocked, data.id, state])

  /* ── Field helpers ── */

  const text = (key: string, opts: { hint?: string; placeholder?: string; area?: boolean; number?: boolean } = {}) => (
    <div key={key} className="flex flex-col gap-1">
      <Label size="small" htmlFor={`sf-${key}`}>{LABELS[key]}</Label>
      {opts.area
        ? <Textarea id={`sf-${key}`} value={state.form[key]} placeholder={opts.placeholder} onChange={(e) => set(key, e.target.value)} rows={3} />
        : <Input id={`sf-${key}`} size="small" value={state.form[key]} placeholder={opts.placeholder} onChange={(e) => set(key, e.target.value)} inputMode={opts.number ? "numeric" : undefined} />}
      {opts.hint && <Text size="xsmall" className="text-ui-fg-subtle">{opts.hint}</Text>}
      {bad.includes(key) && <Text size="xsmall" style={{ color: "#B91C1C" }}>Enter a number, or leave it blank.</Text>}
    </div>
  )

  const picture = (key: string, hint: string) => (
    <div key={key} className="flex flex-col gap-2">
      <Label size="small">{LABELS[key]}</Label>
      <div className="flex items-center gap-3">
        {state.form[key] ? (
          <img src={state.form[key].startsWith("/") && storefront ? `${storefront}${state.form[key]}` : state.form[key]} alt="" style={{ width: 96, height: 64, objectFit: "contain", borderRadius: 6, border: "1px solid var(--border-base, #e5e7eb)", background: "#ECEDDF", flex: "none" }} />
        ) : (
          <div className="rounded-md border border-dashed border-ui-border-strong" style={{ width: 96, height: 64, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>
            <Text size="xsmall" className="text-ui-fg-muted">None</Text>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="small" variant="secondary" asChild disabled={uploading !== null}>
            <label style={{ cursor: "pointer" }}>
              {uploading === key ? "Uploading…" : state.form[key] ? "Replace" : "Upload"}
              <input type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => { upload(key, e.target.files?.[0]); e.currentTarget.value = "" }} />
            </label>
          </Button>
          {state.form[key] ? <Button size="small" variant="transparent" onClick={() => set(key, "")}>Remove</Button> : null}
        </div>
      </div>
      <Text size="xsmall" className="text-ui-fg-subtle">{hint}</Text>
    </div>
  )

  /* A saved colour that isn't in the list still shows, so saving doesn't drop it. */
  const accentOptions = state.form.accent !== NONE && !ACCENTS.some((a) => a.value === state.form.accent)
    ? [...ACCENTS, { value: state.form.accent, label: state.form.accent }]
    : ACCENTS

  /* What the storefront uses when a field is blank (shown as placeholders). */
  const pageHref = !parent || !top || top.id === data.id ? `/products/${data.handle}` : `/products/${top.handle}/${data.handle}`
  const defaultIntro = parent && top ? `${data.name} under ${top.name}. Wholesale pricing for approved buyers.` : `${data.name}. Wholesale pricing for approved buyers.`
  const otherSections = (cats ?? [])
    .filter((c) => c.id !== data.id && typeof c.metadata?.homeOrder === "number")
    .sort((a, b) => (a.metadata!.homeOrder as number) - (b.metadata!.homeOrder as number))
  const nextPosition = otherSections.length ? Math.max(...otherSections.map((c) => c.metadata!.homeOrder as number)) + 1 : 1

  /* ── Steps ── */

  const tileStep = (
    <div className="flex flex-col gap-4">
      {picture("tileImage", parent
        ? "Shown on the tile. Blank: the picture of the category above, or of its first sub-category."
        : "Shown as this category's icon on the shop tabs, and on sub-category tiles that have no picture of their own.")}
      <div className="flex flex-col gap-1">
        <Label size="small">Colour</Label>
        <Select value={state.form.accent} onValueChange={(v) => set("accent", v)}>
          <Select.Trigger><Select.Value /></Select.Trigger>
          <Select.Content>
            <Select.Item value={NONE}>None (black)</Select.Item>
            {accentOptions.map((a) => <Select.Item key={a.value} value={a.value}>{a.label}</Select.Item>)}
          </Select.Content>
        </Select>
        <Text size="xsmall" className="text-ui-fg-subtle">Tints the tile{parent ? " and the top of this category's page" : ""}.</Text>
      </div>
      {parent && parentOnHome && text("tileMeta", { placeholder: "e.g. 30 pre-rolls per box", hint: "Small line above the name on the home page tile." })}
      {parent && parentOnHome && text("tileRetail", { placeholder: "e.g. 2/$10", hint: "Shown as \"Retail …\" on the home page tile." })}
      {text("intro", { area: true, placeholder: defaultIntro, hint: "The line under the title on this category's page. Blank: the grey text." })}
      {parent && (
        <div className="flex items-center gap-2">
          <Checkbox id="sf-coming-soon" checked={state.comingSoon} onCheckedChange={(v) => setState((s) => ({ ...s, comingSoon: v === true }))} />
          <Label size="small" htmlFor="sf-coming-soon">Coming soon (tile dimmed, can't be opened)</Label>
        </div>
      )}
      {parent && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Checkbox id="sf-own-page" checked={state.ownPage} onCheckedChange={(v) => setState((s) => ({ ...s, ownPage: v === true }))} />
            <Label size="small" htmlFor="sf-own-page">Own page</Label>
          </div>
          <Text size="xsmall" className="text-ui-fg-subtle">Off: {data.name} has no page of its own. Its address sends visitors to {parent.name}'s page (a permanent redirect), and menus, tiles and breadcrumbs skip it. Its products, receiving and prices don't change. Turn it back on when you want the page again.</Text>
        </div>
      )}
    </div>
  )

  const homeStep = (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <Switch id="sf-home" checked={onHome} onCheckedChange={(v) => set("homeOrder", v ? String(saved.form.homeOrder || nextPosition) : "")} />
        <Label size="small" htmlFor="sf-home">Show on the home page</Label>
      </div>
      {!onHome ? (
        <Text size="small" className="text-ui-fg-subtle">
          Turn it on to give {data.name} its own home page section{hasChildren ? ", with its sub-categories as tiles" : ""}.
          {!hasChildren ? " The section shows once it has sub-categories." : ""}
        </Text>
      ) : (
        <>
          {text("homeOrder", {
            number: true,
            hint: otherSections.length
              ? `1 = first. Now: ${otherSections.map((c) => `${c.metadata!.homeOrder} ${c.name}`).join(", ")}.`
              : "1 = first.",
          })}
          {text("homeTitle", { placeholder: data.name, hint: "{count} puts in the number of tiles." })}
          {text("homeTitleAccent", { hint: "A word from the title gets a butter highlight; any other word is added after the title, highlighted." })}
          {text("homeSubtitle", { hint: "{names} puts in the tiles' names." })}
          {hasChildren && text("homePriceUnit", { placeholder: "e.g. box", hint: "After the tile price: box → From $40/box." })}
        </>
      )}
    </div>
  )

  const bannerStep = (
    <div className="flex flex-col gap-4">
      {picture("banner", `Optional wide picture under the header of ${data.name}'s page (${pageHref}), about 2000 × 700. Shown whole, never cropped.`)}
      {state.form.banner ? picture("bannerPhone", "A taller copy for phones. Blank: no banner on phones.") : null}
      {state.form.banner ? text("bannerHref", { hint: "Where a click on the banner goes, e.g. /brands/rainbow. Blank: the banner isn't a link." }) : null}
      {state.form.banner ? text("bannerAlt", { placeholder: data.name, hint: "What the banner shows, for screen readers and Google." }) : null}
      {picture("collectionImage", `Optional: the picture under "Seven … One ${data.name}." at the bottom of its product pages (owner, 2026-12-02). Blank: the page banner above, or the parent category's. Shown whole.`)}
      {picture("sizePhoto", `Optional: a straight-on photo of the retail display box, cropped to the box edges, for ${data.name}'s product pages. It replaces the box drawing beside Product specifications, with the W / H / D lines around it. A product's own photo (product page → Product details) wins. Blank: the drawing.`)}
    </div>
  )

  const clip = (s: string) => (s.length > 60 ? `${s.slice(0, 57)}…` : s)
  const saveStep = (
    <div className="flex flex-col gap-4">
      {dirty ? (
        <div className="flex flex-col gap-1">
          <Text size="small" weight="plus">What changes</Text>
          {changes.map((c) => (
            <Text key={c.key} size="small" style={{ wordBreak: "break-word" }}>
              <span className="text-ui-fg-subtle">{c.label}:</span>{" "}
              <span style={{ textDecoration: "line-through", opacity: 0.6 }}>{clip(c.before)}</span>
              {" → "}
              <span>{clip(c.after)}</span>
            </Text>
          ))}
        </div>
      ) : (
        <Text size="small" className="text-ui-fg-subtle">Everything is saved. The site shows it within a minute.</Text>
      )}
      <div>
        {dirty ? <Button onClick={save} isLoading={saving} disabled={blocked}>Save changes</Button> : null}
        {blocked ? <Text size="xsmall" style={{ color: "#B91C1C" }}>Fix the field marked in red before saving.</Text> : null}
      </div>

      <details className="rounded-md border border-ui-border-base px-3 py-2">
        <summary style={{ cursor: "pointer" }} className="txt-compact-small-plus">
          More settings <span className="txt-compact-xsmall text-ui-fg-subtle">· rarely needed</span>
        </summary>
        <div className="flex flex-col gap-4 pt-3">
          {text("sortOrder", { number: true, hint: "Lower comes first among its neighbours. Blank: the order in the category list." })}
          {text("seoTitle", { hint: "This page's title in the browser tab and on Google. Blank: built from the names." })}
          {hasChildren && text("filterLabel", { placeholder: "Type", hint: "Name of the sub-category filter on the shop page, e.g. Tier." })}
          {hasChildren && onHome && text("homeShopAllHref", { hint: "Adds a Shop All tile to the home section linking here, e.g. /products?cannabinoid=cbd." })}
          <div>
            <Text size="small" weight="plus">Products in this category</Text>
            <Text size="xsmall" className="text-ui-fg-subtle">Also applies to every category below this one; a lower category's setting wins.</Text>
          </div>
          {text("productMeta", { placeholder: top?.name ?? data.name, hint: "Small line on each product card, e.g. Gummies · 10 per pouch." })}
          <div className="flex flex-col gap-1">
            <Label size="small">Cannabinoid</Label>
            <Select value={state.form.cannabinoid} onValueChange={(v) => set("cannabinoid", v)}>
              <Select.Trigger><Select.Value /></Select.Trigger>
              <Select.Content>
                <Select.Item value={NONE}>Same as the category above</Select.Item>
                {CANNABINOIDS.map((c) => <Select.Item key={c.value} value={c.value}>{c.label}</Select.Item>)}
              </Select.Content>
            </Select>
            <Text size="xsmall" className="text-ui-fg-subtle">Picks the figure shown on products, the cannabinoid filter and the label figures. D9: a product with no D9 figure shows its CBD, else its CBG.</Text>
          </div>
          <div className="flex flex-col gap-1">
            <Label size="small">Card badge</Label>
            <Select value={state.form.badge} onValueChange={(v) => set("badge", v)}>
              <Select.Trigger><Select.Value /></Select.Trigger>
              <Select.Content>
                <Select.Item value={NONE}>Category name (default)</Select.Item>
                <Select.Item value="thc">THC / Non-THC, from each product's D9 figure</Select.Item>
              </Select.Content>
            </Select>
            <Text size="xsmall" className="text-ui-fg-subtle">The label on each product's photo. THC / Non-THC: a D9 figure reads THC, "ND" reads Non-THC; a product with no D9 figure keeps the category name. Tiers always show their tier.</Text>
          </div>
          <div className="flex flex-col gap-1">
            <Label size="small">Margin calculator</Label>
            <Select value={state.form.marginUnit} onValueChange={(v) => set("marginUnit", v)}>
              <Select.Trigger><Select.Value /></Select.Trigger>
              <Select.Content>
                <Select.Item value={NONE}>Per stock unit (box, QP…) (default)</Select.Item>
                <Select.Item value="piece">Per piece sold to shoppers (pouch)</Select.Item>
              </Select.Content>
            </Select>
            <Text size="xsmall" className="text-ui-fg-subtle">Per piece: the product page's "My retail" calculator works per piece (box price ÷ pieces per box, from Receive stock), and shows "≈ $1.33 a pouch" under the price. Ordering stays per box.</Text>
          </div>
          {text("potencyUnit", { placeholder: "%", hint: "Unit of the cannabinoid figures on products, e.g. mg (per gummy). Blank: %." })}
          {text("productNoun", { placeholder: (top?.name ?? data.name).toLowerCase(), hint: "What one of these products is called, plural: strains, gummies, pre-rolls. Product pages title their sections with it (\"More Rainbow gummies\")." })}
          {!data.parent_category_id && text("suggestionLine", { placeholder: "Something you don't carry yet", hint: "On the cart's \"Ideas for your store\", a store that has never bought from this category may see one of its products with this line under it, e.g. \"An easy add-on at the register\". Blank: \"Something you don't carry yet\"." })}
          {text("railSameSub", { hint: "Line under \"More …\" on product pages. Blank: no line." })}
          {text("railLevelUpSub", { hint: "Line under \"Add more tiers\" (tiered products only). Blank: no line." })}
          {text("railExpandSub", { hint: "Line under \"Expand your categories\". Blank: no line." })}
          {text("detailFocus", { placeholder: "70% 100% 2.2", hint: "Product pages with a formula show a close-up beside \"What's inside\", zoomed into the main photo: across %, down %, zoom (e.g. 70% 100% 2.2 = bottom-right, 2.2×). Add #2 to zoom into the second photo instead (70% 100% 2.2 #2). Blank: no close-up." })}
          {text("detailNote", { placeholder: "Grand size. | 11 g per gummy", hint: "Note card on the close-up: title | small line. Blank: no note." })}
          {text("boxNotes", { area: true, placeholder: "front 16% 41% | Tear-away front turns it into a counter display", hint: "Numbered notes on the angled display box photo (products with a box photo and its corners), with a key beside it. One note a line: front or side, across % from that face's left edge, up % from its foot, | then the text. Up to five. Blank: no notes." })}
          <div className="flex flex-col gap-1">
            <Label size="small">Shelf labels</Label>
            <Select value={state.labels} onValueChange={(v) => setState((s) => ({ ...s, labels: v as Labels }))}>
              <Select.Trigger><Select.Value /></Select.Trigger>
              <Select.Content>
                <Select.Item value="inherit">Same as the category above</Select.Item>
                <Select.Item value="yes">Products can print labels</Select.Item>
                <Select.Item value="no">No labels</Select.Item>
              </Select.Content>
            </Select>
          </div>
          <div className="flex flex-col gap-2">
            <div>
              <Label size="small">Extra product fields</Label>
              <Text size="xsmall" className="text-ui-fg-subtle">Fields every product below gets on its page (e.g. "Flavour", "Pouch size"), shown under Product specifications. Group: the column it sits in ("Gummy", "Retail packaging"). Same for all: a value every product below shows unless it has its own.</Text>
            </div>
            {state.fields.map((f, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <Input size="small" placeholder="Field name" style={{ width: 150 }} value={f.label}
                  onChange={(e) => setField(i, f.fresh ? { label: e.target.value, key: slug(e.target.value) } : { label: e.target.value })} />
                <Input size="small" placeholder="Unit" style={{ width: 70 }} value={f.unit ?? ""} onChange={(e) => setField(i, { unit: e.target.value })} />
                <Input size="small" placeholder="Group" style={{ width: 130 }} value={f.group ?? ""} onChange={(e) => setField(i, { group: e.target.value })} />
                <Input size="small" placeholder="Same for all (optional)" style={{ width: 190 }} value={f.value ?? ""} onChange={(e) => setField(i, { value: e.target.value })} />
                <Button size="small" variant="transparent" onClick={() => setState((s) => ({ ...s, fields: s.fields.filter((_, j) => j !== i) }))}>Remove</Button>
              </div>
            ))}
            {badFields && <Text size="xsmall" style={{ color: "#B91C1C" }}>Each field needs a name, and names must differ.</Text>}
            <div>
              <Button size="small" variant="secondary" onClick={() => setState((s) => ({ ...s, fields: [...s.fields, { key: "", label: "", fresh: true }] }))}>Add field</Button>
            </div>
          </div>
        </div>
      </details>
    </div>
  )

  const body = current === "tile" ? tileStep : current === "home" ? homeStep : current === "banner" ? bannerStep : saveStep

  return (
    <div ref={rootRef}>
      <Container className="divide-y p-0">
        <div className="flex items-center justify-between gap-3 px-6 py-4">
          <div>
            <Heading level="h2">Storefront display</Heading>
            <Text size="small" className="text-ui-fg-subtle">How {data.name} looks on hempmbs.com.</Text>
          </div>
          <div className="flex items-center gap-2">
            <Text size="xsmall" className="text-ui-fg-subtle">{dirty ? "Unsaved changes" : "All saved"}</Text>
            <Button size="small" variant={dirty ? "primary" : "secondary"} onClick={save} isLoading={saving} disabled={!dirty || blocked}>Save</Button>
          </div>
        </div>
        <div className="px-6 py-4">
          <StepBar steps={steps} current={at} reached={steps.length - 1} onPick={setStep} />
        </div>
        <div className="px-6 py-4" style={{ display: "grid", gap: 24, gridTemplateColumns: wide ? "minmax(300px, 380px) minmax(0, 1fr)" : "minmax(0, 1fr)", alignItems: "start" }}>
          <div className="flex flex-col gap-4">
            {body}
            <div className="flex items-center justify-between pt-2">
              {at > 0 ? <Button size="small" variant="transparent" onClick={() => setStep(at - 1)}>Back</Button> : <span />}
              {at < steps.length - 1 ? <Button size="small" variant="secondary" onClick={() => setStep(at + 1)}>Continue</Button> : null}
            </div>
          </div>
          <div style={wide ? { position: "sticky", top: 16 } : undefined}>
            <LivePreview storefront={storefront} payload={payload} />
          </div>
        </div>
      </Container>
    </div>
  )
}

export const config = defineWidgetConfig({
  zone: "product_category.details.after",
})

export default CategoryStorefrontDisplayWidget
