import { defineRouteConfig } from "@medusajs/admin-sdk"
import { Button, Container, Heading, Input, Label, Switch, Text, Textarea, toast } from "@medusajs/ui"
import { useCallback, useEffect, useState } from "react"
import { CategoryProfilesForm } from "../../components/category-profiles-form"
import { PriceLevelForm } from "../../components/price-level-form"
import { ShippingRatesForm } from "../../components/shipping-rates-form"
import { MessageSignatureForm } from "../../components/message-signature-form"
import { formatGrams } from "../../../lib/label-weight"
import { DEFAULT_FEES_BY_GRAMS } from "../../../lib/prepack-defaults"
import { CartIdeasSettingsForm } from "../../components/cart-ideas-settings"

/* Inline gear SVG so we don't need to depend on @medusajs/icons. Sized
 * 20x20 to match the admin sidebar's other icons. */
const GearIcon = () => (
  <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="3"/>
    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
  </svg>
)

/**
 * MBS Settings — central admin screen for every operator-editable system
 * value. Each tab edits one `system_setting` row by `key`.
 *
 * Schema per key (matches seed-settings.ts defaults):
 *   - payment_info        : { dba, mailing_address, bank: {...}, net_terms_default, memo_instruction }
 *   - contact_info        : { support_email, support_phone, hours }
 *   - cancellation_reasons: Array<{ id, label, archived }>
 *   - denial_reasons      : Array<{ id, label, archived }>
 *
 * The admin reads via GET /admin/mbs/settings (one fetch on mount), then
 * each tab POSTs back `{ key, value }` on Save. No optimistic UI — the
 * Save button shows a loading state and we wait for the round-trip.
 */

type SettingRow = { id: string; key: string; value: any; description?: string | null }

const TABS = [
  { id: "payment_info",            label: "Payment Info"            },
  { id: "contact_info",            label: "Contact Info"            },
  { id: "cancellation_reasons",    label: "Cancellation Reasons"    },
  { id: "denial_reasons",          label: "Denial Reasons"          },
  { id: "business_types",          label: "Business Types"          },
  { id: "category_profiles",       label: "Categories"              },
  /* One tab per price level; each lists every category's table for it
   * (components/price-level-form.tsx). Archived categories (THC-P) are
   * left out. */
  { id: "price_default",           label: "Default Prices"          },
  { id: "price_tier_2",            label: "Chain of Stores"         },
  { id: "price_tier_3",            label: "Low Volume"              },
  { id: "price_distro",            label: "Distro Prices"           },
  { id: "price_owner",             label: "Owner Markup"            },
  { id: "shipping_rates",          label: "Shipping Rates"          },
  /* Labels tab edits TWO keys (label_formats + label_barcodes) so it
   * takes `rows` rather than `currentRow`, same as the price tabs. */
  { id: "label_formats",           label: "Labels"                  },
  { id: "standalone_coas",         label: "COA Library"             },
  /* Owner Stores' Packaging Planner: packaging cost per label weight +
   * default usable grams per QP. Sizes come from the Labels tab. */
  { id: "packaging_planner",       label: "Packaging Planner"       },
  { id: "cart_ideas",              label: "Cart ideas"              },
  /* Pre-packed flower: a fee per pack size (sizes from the Labels tab). */
  { id: "prepack",                 label: "Pre-pack"                },
] as const
type TabId = typeof TABS[number]["id"]

async function saveSetting(key: string, value: unknown, description?: string): Promise<SettingRow | null> {
  const res = await fetch("/admin/mbs/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ key, value, description }),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body?.message ?? `Save failed (${res.status})`)
  }
  const json = await res.json()
  return json.setting ?? null
}

const MbsSettingsPage = () => {
  const [tab, setTab] = useState<TabId>(() => {
    /* ?tab=contact_info opens a tab directly (Messages links to the signature). */
    const q = new URLSearchParams(window.location.search).get("tab")
    return (TABS.find((t) => t.id === q)?.id ?? "payment_info") as TabId
  })
  const [rows, setRows] = useState<Record<string, SettingRow>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch("/admin/mbs/settings", { credentials: "include" })
      if (!res.ok) throw new Error(`Load failed (${res.status})`)
      const json = await res.json()
      const map: Record<string, SettingRow> = {}
      for (const r of (json.settings ?? []) as SettingRow[]) map[r.key] = r
      setRows(map)
    } catch (e: any) {
      setError(e?.message ?? "Network error")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const onSaved = useCallback((row: SettingRow | null) => {
    if (!row) return
    setRows((p) => ({ ...p, [row.key]: row }))
  }, [])

  const currentRow = rows[tab]
  const description = currentRow?.description ?? ""

  return (
    <Container className="divide-y p-0">
      <div className="px-6 py-4">
        <Heading level="h1">MBS Settings</Heading>
        <Text size="small" className="text-ui-fg-subtle">
          Operator-editable values used by emails, checkout, and admin flows.
        </Text>
      </div>

      <div className="flex gap-1 px-6 py-3 border-b">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={
              "px-4 py-2 text-sm font-medium border-b-2 transition-colors " +
              (tab === t.id
                ? "border-ui-fg-base text-ui-fg-base"
                : "border-transparent text-ui-fg-subtle hover:text-ui-fg-base")
            }
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="px-6 py-5 min-h-[400px]">
        {loading ? (
          <Text size="small" className="text-ui-fg-subtle">Loading…</Text>
        ) : error ? (
          <Text size="small" className="text-ui-fg-error">{error}</Text>
        ) : (
          <>
            {description && (
              <Text size="small" className="text-ui-fg-subtle mb-4">{description}</Text>
            )}
            {tab === "payment_info" && (
              <PaymentInfoForm row={currentRow} onSaved={onSaved} />
            )}
            {tab === "contact_info" && (
              <ContactInfoForm row={currentRow} onSaved={onSaved} />
            )}
            {tab === "cancellation_reasons" && (
              <ReasonListForm row={currentRow} onSaved={onSaved} keyName="cancellation_reasons" />
            )}
            {tab === "denial_reasons" && (
              <ReasonListForm row={currentRow} onSaved={onSaved} keyName="denial_reasons" />
            )}
            {tab === "business_types" && (
              <ReasonListForm row={currentRow} onSaved={onSaved} keyName="business_types" />
            )}
            {tab === "category_profiles" && <CategoryProfilesForm />}
            {tab === "price_default" && <PriceLevelForm level="default" />}
            {tab === "price_tier_2" && <PriceLevelForm level="tier_2" />}
            {tab === "price_tier_3" && <PriceLevelForm level="tier_3" />}
            {tab === "price_distro" && <PriceLevelForm level="distro" />}
            {tab === "price_owner" && <PriceLevelForm level="owner" />}
            {tab === "shipping_rates" && (
              <ShippingRatesForm />
            )}
            {tab === "label_formats" && (
              <LabelsForm rows={rows} onSaved={onSaved} />
            )}
            {tab === "packaging_planner" && (
              <PackagingPlannerForm rows={rows} onSaved={onSaved} />
            )}
            {tab === "prepack" && (
              <PrepackForm rows={rows} onSaved={onSaved} />
            )}
            {tab === "cart_ideas" && (
              <CartIdeasSettingsForm value={rows["cart_ideas"]?.value}
                onSave={async (v) => onSaved(await saveSetting("cart_ideas", v, "Cart page \"Ideas for your store\": on/off, tabs, ideas per tab, products and categories never suggested."))} />
            )}
            {tab === "standalone_coas" && (
              <StandaloneCoasForm row={currentRow} onSaved={onSaved} />
            )}
          </>
        )}
      </div>
    </Container>
  )
}

/* ─────────────────────────── Payment Info ─────────────────────────── */
type PaymentInfo = {
  dba: string
  mailing_address: string
  bank: {
    bank_name: string
    beneficiary_name: string
    routing_number: string
    account_number: string
    swift_code: string
    account_type: string
  }
  net_terms_default: string
  memo_instruction: string
}
const EMPTY_PAYMENT: PaymentInfo = {
  dba: "", mailing_address: "",
  bank: { bank_name: "", beneficiary_name: "", routing_number: "", account_number: "", swift_code: "", account_type: "checking" },
  net_terms_default: "", memo_instruction: "",
}

const PaymentInfoForm = ({ row, onSaved }: { row?: SettingRow; onSaved: (r: SettingRow | null) => void }) => {
  const [v, setV] = useState<PaymentInfo>(EMPTY_PAYMENT)
  const [saving, setSaving] = useState(false)
  useEffect(() => { if (row?.value) setV({ ...EMPTY_PAYMENT, ...(row.value as PaymentInfo), bank: { ...EMPTY_PAYMENT.bank, ...(row.value as PaymentInfo).bank } }) }, [row])

  const save = async () => {
    setSaving(true)
    try {
      const next = await saveSetting("payment_info", v)
      onSaved(next)
      toast.success("Payment info saved")
    } catch (e: any) {
      toast.error(e?.message ?? "Save failed")
    } finally {
      setSaving(false)
    }
  }
  const setBank = (k: keyof PaymentInfo["bank"]) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setV((p) => ({ ...p, bank: { ...p.bank, [k]: e.target.value } }))

  return (
    <div className="flex flex-col gap-5 max-w-2xl">
      <Field label="DBA (legal business name)">
        <Input value={v.dba} onChange={(e) => setV((p) => ({ ...p, dba: e.target.value }))} />
      </Field>
      <Field label="Mailing address (where checks go)">
        <Textarea rows={2} value={v.mailing_address} onChange={(e) => setV((p) => ({ ...p, mailing_address: e.target.value }))} />
      </Field>

      <div className="border-t pt-4">
        <Heading level="h3" className="mb-3">Bank / Wire info</Heading>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Bank name"><Input value={v.bank.bank_name} onChange={setBank("bank_name")} /></Field>
          <Field label="Beneficiary name"><Input value={v.bank.beneficiary_name} onChange={setBank("beneficiary_name")} /></Field>
          <Field label="Routing / ABA number"><Input value={v.bank.routing_number} onChange={setBank("routing_number")} /></Field>
          <Field label="Account number"><Input value={v.bank.account_number} onChange={setBank("account_number")} /></Field>
          <Field label="SWIFT (international)"><Input value={v.bank.swift_code} onChange={setBank("swift_code")} /></Field>
          <Field label="Account type"><Input value={v.bank.account_type} onChange={setBank("account_type")} /></Field>
        </div>
      </div>

      <Field label="Net Terms default text">
        <Textarea rows={2} value={v.net_terms_default} onChange={(e) => setV((p) => ({ ...p, net_terms_default: e.target.value }))} />
      </Field>
      <Field label="Memo instruction (shown to customers)">
        <Input value={v.memo_instruction} onChange={(e) => setV((p) => ({ ...p, memo_instruction: e.target.value }))} />
      </Field>

      <div>
        <Button variant="primary" onClick={save} isLoading={saving}>Save Payment Info</Button>
      </div>
    </div>
  )
}

/* ─────────────────────────── Contact Info ─────────────────────────── */
type ContactInfo = { support_email: string; support_phone: string; hours: string }
const EMPTY_CONTACT: ContactInfo = { support_email: "", support_phone: "", hours: "" }

const ContactInfoForm = ({ row, onSaved }: { row?: SettingRow; onSaved: (r: SettingRow | null) => void }) => {
  const [v, setV] = useState<ContactInfo>(EMPTY_CONTACT)
  const [saving, setSaving] = useState(false)
  useEffect(() => { if (row?.value) setV({ ...EMPTY_CONTACT, ...(row.value as ContactInfo) }) }, [row])

  const save = async () => {
    setSaving(true)
    try {
      const next = await saveSetting("contact_info", v)
      onSaved(next)
      toast.success("Contact info saved")
    } catch (e: any) {
      toast.error(e?.message ?? "Save failed")
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="flex flex-col gap-5 max-w-xl">
      <Field label="Support email"><Input type="email" value={v.support_email} onChange={(e) => setV((p) => ({ ...p, support_email: e.target.value }))} /></Field>
      <Field label="Support phone"><Input value={v.support_phone} onChange={(e) => setV((p) => ({ ...p, support_phone: e.target.value }))} /></Field>
      <Field label="Hours"><Input value={v.hours} onChange={(e) => setV((p) => ({ ...p, hours: e.target.value }))} /></Field>
      <div>
        <Button variant="primary" onClick={save} isLoading={saving}>Save Contact Info</Button>
      </div>
      <div className="border-t border-ui-border-base pt-6">
        <MessageSignatureForm contact={{ phone: v.support_phone, email: v.support_email }} />
      </div>
    </div>
  )
}

/* ──────────────────────── Reason List (shared) ──────────────────────── */
type Reason = { id: string; label: string; archived: boolean }

const slugify = (s: string) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "")

const ReasonListForm = ({ row, onSaved, keyName }: { row?: SettingRow; onSaved: (r: SettingRow | null) => void; keyName: "cancellation_reasons" | "denial_reasons" | "business_types" }) => {
  const [items, setItems] = useState<Reason[]>([])
  const [newLabel, setNewLabel] = useState("")
  const [saving, setSaving] = useState(false)
  useEffect(() => { if (Array.isArray(row?.value)) setItems(row.value as Reason[]) }, [row])

  const add = () => {
    const label = newLabel.trim()
    if (!label) return
    let id = slugify(label)
    let n = 1
    while (items.some((r) => r.id === id)) { id = `${slugify(label)}_${++n}` }
    setItems((p) => [...p, { id, label, archived: false }])
    setNewLabel("")
  }
  const updateLabel = (id: string, label: string) => setItems((p) => p.map((r) => r.id === id ? { ...r, label } : r))
  const toggleArchived = (id: string) => setItems((p) => p.map((r) => r.id === id ? { ...r, archived: !r.archived } : r))
  const remove = (id: string) => {
    if (!confirm("Remove this reason permanently? Past orders/applications referencing this id will keep showing the label, but it won't appear in the dropdown anymore.")) return
    setItems((p) => p.filter((r) => r.id !== id))
  }

  /* "Reasons" → "Business Types" copy swap when this form is rendered
   * for the business_types tab. Same shape + behaviour underneath; just
   * makes the toast + button label honest. */
  const noun = keyName === "business_types" ? "Business Types" : "Reasons"

  const save = async () => {
    setSaving(true)
    try {
      const next = await saveSetting(keyName, items)
      onSaved(next)
      toast.success(`${noun} saved`)
    } catch (e: any) {
      toast.error(e?.message ?? "Save failed")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-4 max-w-2xl">
      <div className="flex flex-col gap-2">
        {items.length === 0 ? (
          <Text size="small" className="text-ui-fg-subtle">No reasons yet — add one below.</Text>
        ) : items.map((r) => (
          <div key={r.id} className="flex items-center gap-2 border px-3 py-2">
            <Input
              value={r.label}
              onChange={(e) => updateLabel(r.id, e.target.value)}
              className="flex-1"
            />
            <Text size="xsmall" className="text-ui-fg-muted font-mono px-2">{r.id}</Text>
            <Button variant={r.archived ? "secondary" : "transparent"} size="small" onClick={() => toggleArchived(r.id)}>
              {r.archived ? "Archived" : "Active"}
            </Button>
            <Button variant="danger" size="small" onClick={() => remove(r.id)}>Remove</Button>
          </div>
        ))}
      </div>

      <div className="flex items-center gap-2 border-t pt-4">
        <Input
          placeholder="New reason label…"
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add() } }}
          className="flex-1"
        />
        <Button variant="secondary" onClick={add}>Add</Button>
      </div>

      <div>
        <Button variant="primary" onClick={save} isLoading={saving}>Save {noun}</Button>
      </div>
    </div>
  )
}

/* ──────────────────── Flower tiers (shipping, labels) ──────────────────── */
/* Price tables moved to the per-level tabs (components/price-level-form,
 * built from the category profiles). Shipping and Labels still lay out
 * the flower tier ladder from these. */
type TierKey = "classic" | "exotic" | "super" | "snow" | "rapper"

const TIER_ORDER: TierKey[] = ["classic", "exotic", "super", "snow", "rapper"]
const TIER_LABELS: Record<TierKey, string> = {
  classic: "Classic",
  exotic:  "Exotic",
  super:   "Super",
  snow:    "Snow",
  rapper:  "Rapper",
}

/* ─────────────────────────── Labels ─────────────────────────── */
/**
 * Labels tab — two settings keys edited together:
 *   label_formats  : Array<{ id, label, weight_text, width_in, height_in,
 *                            barcode, order, archived }>
 *   label_barcodes : { <branch>: { <tier>: { <format id>: string } } }
 *
 * The barcode grid is driven BY the format list (columns) and the tier
 * ladder (rows), so adding a weight above immediately adds a column
 * below — no second place to keep in sync. Formats with barcode=false
 * (QP) are left out of the grid entirely.
 *
 * One barcode table per tier ladder that prints labels: a category with
 * children (Flower → CBD) whose category settings resolve labels on and
 * a cannabinoid, keyed by that cannabinoid (what the storefront looks up).
 * Read live from Medusa, so a new labelled line gets a table with no code
 * change. Inactive lines are listed after the active ones.
 */
type LabelFormat = {
  id: string
  label: string
  weight_text: string
  width_in: number
  height_in: number
  barcode: boolean
  order: number
  archived: boolean
}
type LabelBarcodes = Record<string, Record<string, Record<string, string>>>

type LabelBranch = { key: string; title: string; active: boolean }
type AdminCategory = { id: string; name: string; handle: string; parent_category_id: string | null; is_active: boolean; metadata: Record<string, unknown> | null }

/** Tier ladders that print labels, from the category tree. A setting
 *  comes from the nearest category that sets it, as on the storefront. */
function labelBranchesFrom(cats: AdminCategory[]): LabelBranch[] {
  const byId = new Map(cats.map((c) => [c.id, c]))
  const chain = (c: AdminCategory) => {
    const out: AdminCategory[] = []
    for (let n: AdminCategory | undefined = c; n && out.length < 20; n = n.parent_category_id ? byId.get(n.parent_category_id) : undefined) out.push(n)
    return out
  }
  const setting = (c: AdminCategory, key: string) => {
    for (const n of chain(c)) {
      const v = n.metadata?.[key]
      if (v !== undefined && v !== null && v !== "") return v
    }
    return undefined
  }
  const out: LabelBranch[] = []
  for (const c of cats) {
    if (!c.parent_category_id || !cats.some((x) => x.parent_category_id === c.id)) continue
    const cannabinoid = setting(c, "cannabinoid")
    if (setting(c, "labels") !== true || typeof cannabinoid !== "string" || out.some((b) => b.key === cannabinoid)) continue
    const top = chain(c).at(-1)!
    out.push({ key: cannabinoid, title: `${c.name} ${top.name}`, active: chain(c).every((n) => n.is_active !== false) })
  }
  return out.sort((a, b) => Number(b.active) - Number(a.active) || a.title.localeCompare(b.title))
}

function readLabelFormats(row?: SettingRow): LabelFormat[] {
  const raw = Array.isArray(row?.value) ? row!.value : []
  return raw
    .map((f: any, i: number) => ({
      id: String(f?.id ?? ""),
      label: String(f?.label ?? ""),
      weight_text: String(f?.weight_text ?? ""),
      width_in: Number(f?.width_in) || 0,
      height_in: Number(f?.height_in) || 0,
      barcode: f?.barcode !== false,
      order: Number.isFinite(Number(f?.order)) ? Number(f.order) : i + 1,
      archived: f?.archived === true,
    }))
    .filter((f: LabelFormat) => f.id)
    .sort((a: LabelFormat, b: LabelFormat) => a.order - b.order)
}

/** Saved numbers for every branch — including ones no longer shown — so a
 *  save never drops a line's barcodes. */
function readLabelBarcodes(row: SettingRow | undefined, branches: LabelBranch[]): LabelBarcodes {
  const raw = (row?.value ?? {}) as any
  const out: LabelBarcodes = {}
  const keys = new Set<string>([...Object.keys(raw ?? {}), ...branches.map((b) => b.key)])
  for (const key of keys) {
    out[key] = {}
    for (const tier of TIER_ORDER) {
      const cell = raw?.[key]?.[tier] ?? {}
      const tierMap: Record<string, string> = {}
      for (const [k, v] of Object.entries(cell)) tierMap[k] = String(v ?? "")
      out[key][tier] = tierMap
    }
  }
  return out
}

const LabelsForm = ({ rows, onSaved }: { rows: Record<string, SettingRow>; onSaved: (r: SettingRow | null) => void }) => {
  const [formats, setFormats] = useState<LabelFormat[]>([])
  const [barcodes, setBarcodes] = useState<LabelBarcodes>({})
  const [branches, setBranches] = useState<LabelBranch[] | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    fetch("/admin/product-categories?limit=1000&fields=id,name,handle,parent_category_id,is_active,metadata", { credentials: "include" })
      .then((r) => r.json())
      .then((j) => setBranches(labelBranchesFrom((j.product_categories ?? []) as AdminCategory[])))
      .catch(() => setBranches([]))
  }, [])

  useEffect(() => {
    setFormats(readLabelFormats(rows["label_formats"]))
    setBarcodes(readLabelBarcodes(rows["label_barcodes"], branches ?? []))
  }, [rows, branches])

  const setFormatField = (idx: number, field: keyof LabelFormat) => (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const raw = e.target.value
    setFormats((prev) =>
      prev.map((f, i) => {
        if (i !== idx) return f
        if (field === "width_in" || field === "height_in" || field === "order") {
          const n = parseFloat(raw)
          return { ...f, [field]: Number.isFinite(n) ? n : 0 }
        }
        return { ...f, [field]: raw }
      }),
    )
  }

  const toggleFormatFlag = (idx: number, field: "barcode" | "archived") => (checked: boolean) => {
    setFormats((prev) => prev.map((f, i) => (i === idx ? { ...f, [field]: checked } : f)))
  }

  const addFormat = () => {
    setFormats((prev) => [
      ...prev,
      {
        id: "",
        label: "",
        weight_text: "",
        width_in: 2,
        height_in: 1,
        barcode: true,
        order: prev.length + 1,
        archived: false,
      },
    ])
  }

  const setBarcode = (branch: string, tier: string, formatId: string) => (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const v = e.target.value
    setBarcodes((prev) => ({
      ...prev,
      [branch]: {
        ...(prev[branch] ?? {}),
        [tier]: { ...(prev[branch]?.[tier] ?? {}), [formatId]: v },
      },
    }))
  }

  /* Only formats that actually carry a barcode get a column. QP is a
   * wholesale unit — no retail scan, so no number to assign. */
  const barcodeFormats = formats.filter((f) => f.barcode && !f.archived && f.id)

  const save = async () => {
    const ids = formats.map((f) => f.id.trim()).filter(Boolean)
    if (ids.length !== formats.length) {
      toast.error("Every format needs an id (e.g. 3.5g)")
      return
    }
    if (new Set(ids).size !== ids.length) {
      toast.error("Format ids must be unique")
      return
    }
    setBusy(true)
    try {
      const cleaned = formats
        .map((f, i) => ({
          ...f,
          id: f.id.trim(),
          label: f.label.trim() || f.id.trim(),
          weight_text: f.weight_text.trim() || f.id.trim().toUpperCase(),
          order: Number.isFinite(f.order) ? f.order : i + 1,
        }))
        .sort((a, b) => a.order - b.order)
      const savedFormats = await saveSetting("label_formats", cleaned)
      const savedBarcodes = await saveSetting("label_barcodes", barcodes)
      onSaved(savedFormats)
      onSaved(savedBarcodes)
      toast.success("Label settings saved")
    } catch (e: any) {
      toast.error(e?.message ?? "Save failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-8 max-w-4xl">
      <div className="flex flex-col gap-3">
        <Heading level="h3">Label formats</Heading>
        <Text size="small" className="text-ui-fg-subtle">
          One row per weight a buyer can print. <strong>Width × Height</strong> is the physical
          label stock in inches. Turn <strong>Barcode</strong> off for wholesale units that
          don&apos;t get a retail scan. <strong>Archived</strong> hides a format from the
          storefront without dropping the barcodes already assigned to it.
        </Text>

        <div className="border">
          <div className="grid grid-cols-[1fr_1fr_1fr_80px_80px_90px_90px] border-b bg-ui-bg-subtle">
            {["Id", "Button label", "Prints as", "Width in", "Height in", "Barcode", "Archived"].map((h) => (
              <div key={h} className="px-3 py-2 font-mono text-xs uppercase tracking-wider text-ui-fg-subtle">{h}</div>
            ))}
          </div>
          {formats.map((f, idx) => (
            <div key={idx} className={`grid grid-cols-[1fr_1fr_1fr_80px_80px_90px_90px] items-center${idx < formats.length - 1 ? " border-b" : ""}`}>
              <div className="p-1.5"><Input value={f.id} onChange={setFormatField(idx, "id")} placeholder="3.5g" /></div>
              <div className="p-1.5"><Input value={f.label} onChange={setFormatField(idx, "label")} placeholder="3.5g" /></div>
              <div className="p-1.5"><Input value={f.weight_text} onChange={setFormatField(idx, "weight_text")} placeholder="3.5G" /></div>
              <div className="p-1.5"><Input type="number" min={0} step={0.1} value={f.width_in || ""} onChange={setFormatField(idx, "width_in")} className="text-right" /></div>
              <div className="p-1.5"><Input type="number" min={0} step={0.1} value={f.height_in || ""} onChange={setFormatField(idx, "height_in")} className="text-right" /></div>
              <div className="p-1.5 flex justify-center"><Switch checked={f.barcode} onCheckedChange={toggleFormatFlag(idx, "barcode")} /></div>
              <div className="p-1.5 flex justify-center"><Switch checked={f.archived} onCheckedChange={toggleFormatFlag(idx, "archived")} /></div>
            </div>
          ))}
        </div>

        <div>
          <Button variant="secondary" size="small" onClick={addFormat} disabled={busy}>Add format</Button>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <Heading level="h3">Barcodes</Heading>
        <Text size="small" className="text-ui-fg-subtle">
          One Code 128 number per tier and weight — every strain in that tier prints the same
          number. Leave a cell blank and no barcode prints for it. Columns follow the formats
          above.
        </Text>

        {branches === null && <Text size="small" className="text-ui-fg-subtle">Loading categories…</Text>}
        {branches?.length === 0 && (
          <Text size="small" className="text-ui-fg-subtle">No tier ladder prints labels. Turn on Shelf labels and set a Cannabinoid on a category (Storefront display panel).</Text>
        )}
        {(branches ?? []).map((b) => (
          <div key={b.key} className="flex flex-col gap-2">
            <Text size="small" weight="plus">{b.title}{b.active ? "" : " (inactive)"}</Text>
            <div className="border">
              <div className="grid border-b bg-ui-bg-subtle" style={{ gridTemplateColumns: `120px repeat(${barcodeFormats.length}, minmax(0, 1fr))` }}>
                <div className="px-3 py-2 font-mono text-xs uppercase tracking-wider text-ui-fg-subtle">Tier</div>
                {barcodeFormats.map((f) => (
                  <div key={f.id} className="px-3 py-2 font-mono text-xs uppercase tracking-wider text-ui-fg-subtle text-center">{f.label || f.id}</div>
                ))}
              </div>
              {TIER_ORDER.map((tier, idx) => (
                <div
                  key={tier}
                  className={idx < TIER_ORDER.length - 1 ? "grid border-b" : "grid"}
                  style={{ gridTemplateColumns: `120px repeat(${barcodeFormats.length}, minmax(0, 1fr))` }}
                >
                  <div className="px-3 py-2 font-medium text-sm flex items-center">{TIER_LABELS[tier]}</div>
                  {barcodeFormats.map((f) => (
                    <div key={f.id} className="p-1.5">
                      <Input
                        value={barcodes[b.key]?.[tier]?.[f.id] ?? ""}
                        onChange={setBarcode(b.key, tier, f.id)}
                        placeholder="—"
                        className="text-center font-mono"
                      />
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div>
        <Button onClick={save} disabled={busy}>{busy ? "Saving…" : "Save label settings"}</Button>
      </div>
    </div>
  )
}

/* ─────────────────────── COA Library (standalone) ─────────────────────── */
/* Lab reports for strains we don't carry as products. The storefront
 * lists them on /coas beside the product COAs (public route
 * /store/mbs/standalone-coas) and streams each file at /coa/lab/<id>.
 *
 * `id` is minted from the strain name when the row is created and never
 * changes afterwards — it's the public URL, and someone may have it
 * bookmarked or printed. Renaming the strain only changes the label.
 *
 * Files go through the same upload endpoint receiving uses, so they land
 * in the same bucket under coas/. */
type StandaloneCoa = {
  id: string
  strain: string
  category: string
  cannabinoid: "" | "cbd" | "cbg"
  primary_percent: string
  total_cannabinoids: string
  lab: string
  reported: string
  file_url: string
  archived: boolean
}

const coaSlug = (s: string) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "coa"

function readStandaloneCoas(row?: SettingRow): StandaloneCoa[] {
  if (!Array.isArray(row?.value)) return []
  return (row!.value as any[]).map((c) => ({
    id: String(c?.id ?? ""),
    strain: String(c?.strain ?? ""),
    category: String(c?.category ?? "flower"),
    cannabinoid: c?.cannabinoid === "cbd" || c?.cannabinoid === "cbg" ? c.cannabinoid : "",
    primary_percent: String(c?.primary_percent ?? ""),
    total_cannabinoids: String(c?.total_cannabinoids ?? ""),
    lab: String(c?.lab ?? ""),
    reported: String(c?.reported ?? ""),
    file_url: String(c?.file_url ?? ""),
    archived: c?.archived === true,
  }))
}

async function uploadCoaFiles(files: File[]): Promise<Array<{ url: string; originalName: string }>> {
  const fd = new FormData()
  for (const f of files) fd.append("coas", f)
  const res = await fetch("/admin/receiving/coa-upload", { method: "POST", credentials: "include", body: fd })
  const json = await res.json().catch(() => ({}))
  if (!res.ok || !json.ok) throw new Error(json?.error ?? `Upload failed (${res.status})`)
  if ((json.errors ?? []).length > 0) {
    toast.error(`Some files failed: ${json.errors.map((e: any) => `${e.originalName} (${e.error})`).join(", ")}`)
  }
  return json.files ?? []
}

const NATIVE_SELECT = "h-8 border border-ui-border-base bg-ui-bg-field px-2 text-sm rounded-md"

const StandaloneCoasForm = ({ row, onSaved }: { row?: SettingRow; onSaved: (r: SettingRow | null) => void }) => {
  const [items, setItems] = useState<StandaloneCoa[]>([])
  const [saving, setSaving] = useState(false)
  const [uploading, setUploading] = useState(false)
  useEffect(() => { setItems(readStandaloneCoas(row)) }, [row])

  const patch = (id: string, p: Partial<StandaloneCoa>) =>
    setItems((prev) => prev.map((c) => c.id === id ? { ...c, ...p } : c))

  const uniqueId = (strain: string, taken: StandaloneCoa[]) => {
    const base = coaSlug(strain)
    let id = base
    let n = 1
    while (taken.some((c) => c.id === id)) id = `${base}-${++n}`
    return id
  }

  /* One new row per file; the file name (minus extension) seeds the
   * strain so naming files "Berry Pie.pdf" before upload saves typing. */
  const addFiles = async (list: FileList | null) => {
    const files = Array.from(list ?? [])
    if (files.length === 0) return
    setUploading(true)
    try {
      const uploaded = await uploadCoaFiles(files)
      setItems((prev) => {
        const next = [...prev]
        for (const u of uploaded) {
          const strain = u.originalName.replace(/\.[^.]+$/, "").trim()
          next.push({
            id: uniqueId(strain, next),
            strain,
            category: "flower",
            cannabinoid: "cbd",
            primary_percent: "",
            total_cannabinoids: "",
            lab: "",
            reported: "",
            file_url: u.url,
            archived: false,
          })
        }
        return next
      })
      if (uploaded.length > 0) toast.success(`${uploaded.length} uploaded — fill in the details, then Save`)
    } catch (e: any) {
      toast.error(e?.message ?? "Upload failed")
    } finally {
      setUploading(false)
    }
  }

  const replaceFile = async (id: string, list: FileList | null) => {
    const file = list?.[0]
    if (!file) return
    setUploading(true)
    try {
      const [u] = await uploadCoaFiles([file])
      if (u) {
        patch(id, { file_url: u.url })
        toast.success("File replaced — Save to publish")
      }
    } catch (e: any) {
      toast.error(e?.message ?? "Upload failed")
    } finally {
      setUploading(false)
    }
  }

  const remove = (id: string) => {
    if (!confirm("Remove this COA from the library? Its /coa/lab link will stop working. Archive instead if you may need it back.")) return
    setItems((prev) => prev.filter((c) => c.id !== id))
  }

  const save = async () => {
    const unnamed = items.find((c) => !c.strain.trim())
    if (unnamed) { toast.error("Every COA needs a strain name"); return }
    setSaving(true)
    try {
      const value = items.map((c) => ({ ...c, strain: c.strain.trim() }))
      const next = await saveSetting(
        "standalone_coas",
        value,
        "Lab reports for strains we don't sell as products. Listed on the public /coas page next to product COAs.",
      )
      onSaved(next)
      toast.success("COA library saved")
    } catch (e: any) {
      toast.error(e?.message ?? "Save failed")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {items.length === 0 ? (
        <Text size="small" className="text-ui-fg-subtle">No standalone COAs yet — upload one below.</Text>
      ) : items.map((c) => (
        <div key={c.id} className={"border p-4 flex flex-col gap-3" + (c.archived ? " opacity-60" : "")}>
          <div className="grid grid-cols-4 gap-3">
            <Field label="Strain">
              <Input value={c.strain} onChange={(e) => patch(c.id, { strain: e.target.value })} />
            </Field>
            <Field label="Cannabinoid">
              <select
                className={NATIVE_SELECT}
                value={c.cannabinoid}
                onChange={(e) => patch(c.id, { cannabinoid: e.target.value as StandaloneCoa["cannabinoid"] })}
              >
                <option value="cbd">CBD</option>
                <option value="cbg">CBG</option>
                <option value="">Other</option>
              </select>
            </Field>
            <Field label={`Total ${c.cannabinoid ? c.cannabinoid.toUpperCase() : "primary"} %`}>
              <Input value={c.primary_percent} placeholder="4.08%" onChange={(e) => patch(c.id, { primary_percent: e.target.value })} />
            </Field>
            <Field label="Total cannabinoids %">
              <Input value={c.total_cannabinoids} placeholder="4.93%" onChange={(e) => patch(c.id, { total_cannabinoids: e.target.value })} />
            </Field>
            <Field label="Lab">
              <Input value={c.lab} placeholder="Pinnacle Analytics" onChange={(e) => patch(c.id, { lab: e.target.value })} />
            </Field>
            <Field label="Date reported">
              <Input type="date" value={c.reported} onChange={(e) => patch(c.id, { reported: e.target.value })} />
            </Field>
          </div>
          <div className="flex items-center gap-2">
            <Text size="xsmall" className="text-ui-fg-muted font-mono flex-1">/coa/lab/{c.id}</Text>
            {c.file_url && (
              <a href={c.file_url} target="_blank" rel="noopener noreferrer" className="text-ui-fg-interactive text-sm underline">View file</a>
            )}
            <label className="text-sm cursor-pointer border px-3 py-1">
              Replace file
              <input
                type="file"
                accept="application/pdf,image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={(e) => { replaceFile(c.id, e.target.files); e.target.value = "" }}
              />
            </label>
            <Button variant={c.archived ? "secondary" : "transparent"} size="small" onClick={() => patch(c.id, { archived: !c.archived })}>
              {c.archived ? "Archived" : "Active"}
            </Button>
            <Button variant="danger" size="small" onClick={() => remove(c.id)}>Remove</Button>
          </div>
        </div>
      ))}

      <div className="flex items-center gap-3 border-t pt-4">
        <label className="text-sm cursor-pointer border px-3 py-2 font-medium">
          {uploading ? "Uploading…" : "Upload COAs"}
          <input
            type="file"
            multiple
            accept="application/pdf,image/png,image/jpeg,image/webp"
            className="hidden"
            disabled={uploading}
            onChange={(e) => { addFiles(e.target.files); e.target.value = "" }}
          />
        </label>
        <Text size="xsmall" className="text-ui-fg-subtle">PDF or image. Name files after the strain to pre-fill the name.</Text>
      </div>

      <div>
        <Button variant="primary" onClick={save} isLoading={saving} disabled={uploading}>Save COA Library</Button>
      </div>
    </div>
  )
}

/* ─────────────────────────── Tiny atom ─────────────────────────── */
/* ─────────────────────── Packaging Planner ─────────────────────── */
/**
 * packaging_planner : { usable_grams_per_unit, packaging_costs: { <label format id>: number } }
 *
 * Shown to Owner Stores on each order's Packaging Planner sheet: the cost
 * per size is added to each package's flower cost; usable grams per QP
 * is the sheet's starting value (buyers can change it per order). Sizes
 * are the gram-weight label formats from the Labels tab, so adding a
 * weight there adds it here and on the sheet.
 */
const PackagingPlannerForm = ({ rows, onSaved }: { rows: Record<string, SettingRow>; onSaved: (r: SettingRow | null) => void }) => {
  const sizes = readLabelFormats(rows["label_formats"])
    .filter((f) => !f.archived)
    .map((f) => ({ ...f, grams: formatGrams(f) }))
    .filter((f) => f.grams != null && f.grams > 0)
  const [usable, setUsable] = useState("110")
  const [costs, setCosts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    const v = (rows["packaging_planner"]?.value ?? {}) as { usable_grams_per_unit?: number; packaging_costs?: Record<string, number> }
    setUsable(String(v.usable_grams_per_unit ?? 110))
    setCosts(Object.fromEntries(Object.entries(v.packaging_costs ?? {}).map(([k, c]) => [k, String(c)])))
  }, [rows])

  const save = async () => {
    const u = Number(usable)
    if (!Number.isFinite(u) || u <= 0) { toast.error("Usable grams per QP must be a positive number"); return }
    const packaging_costs: Record<string, number> = {}
    for (const s of sizes) {
      const raw = (costs[s.id] ?? "").trim()
      if (raw === "") continue
      const c = Number(raw)
      if (!Number.isFinite(c) || c < 0) { toast.error(`Packaging cost for ${s.label} must be 0 or more`); return }
      packaging_costs[s.id] = Math.round(c * 100) / 100
    }
    setSaving(true)
    try {
      const next = await saveSetting("packaging_planner", { usable_grams_per_unit: u, packaging_costs },
        "Owner Stores Packaging Planner: packaging cost per size (jar/bag + label) and the default usable grams per QP.")
      onSaved(next)
      toast.success("Packaging Planner settings saved")
    } catch (e: any) {
      toast.error(e?.message ?? "Save failed")
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-col gap-5 max-w-xl">
      <Field label="Usable grams per QP (default)">
        <Input type="number" min={1} step="0.1" value={usable} onChange={(e) => setUsable(e.target.value)} className="w-32" />
      </Field>
      <div className="flex flex-col gap-2">
        <Label size="xsmall" weight="plus">Packaging cost per package (jar or bag + label)</Label>
        {sizes.length === 0 && (
          <Text size="small" className="text-ui-fg-subtle">No gram-weight label sizes yet. Add them in the Labels tab.</Text>
        )}
        {sizes.map((s) => (
          <div key={s.id} className="flex items-center gap-3">
            <Text size="small" className="w-16">{s.label}</Text>
            <Input type="number" min={0} step="0.01" placeholder="0.00" value={costs[s.id] ?? ""}
              onChange={(e) => setCosts((p) => ({ ...p, [s.id]: e.target.value }))} className="w-32" />
          </div>
        ))}
      </div>
      <div>
        <Button variant="primary" onClick={save} isLoading={saving}>Save Packaging Planner</Button>
      </div>
    </div>
  )
}

/* ─────────────────────── Pre-packed flower ─────────────────────── */
/**
 * prepack : { fees: { <label format id>: number }, costs: { <label format id>: number } }
 *
 * The fee a buyer pays per pack when they have a QP / ½ LB / LB pre-packed
 * (lib/prepack.ts; who can is the customer page's "Pre-packed flower"
 * switch). Folded into the flower price on the site; QuickBooks gets it as
 * a "Pre-pack service" line. Sizes are the gram-weight label formats;
 * packs are split from the size's net grams (QP 113 g). Until this is
 * saved the starting fees apply (DEFAULT_FEES_BY_GRAMS), shown filled in.
 */
const PrepackForm = ({ rows, onSaved }: { rows: Record<string, SettingRow>; onSaved: (r: SettingRow | null) => void }) => {
  const sizes = readLabelFormats(rows["label_formats"])
    .filter((f) => !f.archived)
    .map((f) => ({ ...f, grams: formatGrams(f) }))
    .filter((f) => f.grams != null && f.grams > 0)
  const saved = rows["prepack"]?.value as {
    fees?: Record<string, number>; owner_fees?: Record<string, number>; costs?: Record<string, number>
  } | undefined
  const [fees, setFees] = useState<Record<string, string>>({})
  /* Owner Stores fee per pack (owner, 2026-12-17): what Owner Stores buyers
   * pay in place of the fee. Blank = they pay the standard fee. */
  const [ownerFees, setOwnerFees] = useState<Record<string, string>>({})
  /* Our cost per pack (jar / bag + label): Analytics' packing profit (owner,
   * 2026-12-17). Internal only; buyers never see it. Blank = not set. */
  const [costs, setCosts] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    const nextFees: Record<string, string> = {}
    const nextCosts: Record<string, string> = {}
    const nextOwner: Record<string, string> = {}
    for (const s of sizes) {
      const o = saved?.owner_fees?.[s.id]
      nextOwner[s.id] = o == null ? "" : String(o)
      const v = saved?.fees?.[s.id] ?? DEFAULT_FEES_BY_GRAMS[String(s.grams)]
      nextFees[s.id] = v == null ? "" : String(v)
      const c = saved?.costs?.[s.id]
      nextCosts[s.id] = c == null ? "" : String(c)
    }
    setFees(nextFees)
    setOwnerFees(nextOwner)
    setCosts(nextCosts)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows])

  const money = (n: number) => `$${n.toFixed(2)}`
  const save = async () => {
    const outFees: Record<string, number> = {}
    const outCosts: Record<string, number> = {}
    const outOwner: Record<string, number> = {}
    for (const s of sizes) {
      const raw = (fees[s.id] ?? "").trim()
      const f = raw === "" ? 0 : Number(raw)
      if (!Number.isFinite(f) || f < 0) { toast.error(`The fee for ${s.label} must be 0 or more`); return }
      outFees[s.id] = Math.round(f * 100) / 100
      const rawO = (ownerFees[s.id] ?? "").trim()
      if (rawO !== "") {
        const o = Number(rawO)
        if (!Number.isFinite(o) || o < 0) { toast.error(`The Owner Stores fee for ${s.label} must be 0 or more`); return }
        outOwner[s.id] = Math.round(o * 100) / 100
      }
      const rawC = (costs[s.id] ?? "").trim()
      if (rawC === "") continue
      const c = Number(rawC)
      if (!Number.isFinite(c) || c < 0) { toast.error(`Our cost for ${s.label} must be 0 or more`); return }
      outCosts[s.id] = Math.round(c * 100) / 100
    }
    setSaving(true)
    try {
      const next = await saveSetting("prepack", { fees: outFees, owner_fees: outOwner, costs: outCosts },
        "Pre-packed flower: packing fee per pack (added to the flower price; QuickBooks shows it as a Pre-pack service line), the Owner Stores fee per pack (Owner Stores buyers pay it in place of the fee; blank = the fee) and our cost per pack (Analytics only), by label size.")
      onSaved(next)
      toast.success("Pre-pack settings saved. Carts pick up new fees on their next view.")
    } catch (e: any) {
      toast.error(e?.message ?? "Save failed")
    } finally {
      setSaving(false)
    }
  }

  const grid = { display: "grid", gridTemplateColumns: "64px 120px 140px 120px 1fr", gap: 12, alignItems: "center" } as const
  return (
    /* Inline layout: the admin stylesheet only has the Tailwind classes Medusa's own screens use. */
    <div style={{ display: "flex", flexDirection: "column", gap: 20, maxWidth: 760 }}>
      <Text size="small" className="text-ui-fg-subtle">
        The fee is what a buyer pays per pack when they order a QP, ½ LB or LB pre-packed. It&apos;s added to the flower
        price (the buyer sees one price and its $/g); QuickBooks gets it as a separate &ldquo;Pre-pack service&rdquo; line.
        Owner Stores buyers pay the Owner Stores fee instead (left blank, they pay the fee).
        Our cost is what a pack costs us (jar or bag + label). Buyers never see it; Analytics uses it for the packing profit.
        Switch buyers on from their customer page. Packs are split from the size&apos;s full weight (113 g in a QP,
        227 g in a ½ LB, 454 g in a LB); what the packs don&apos;t use ships in a labelled bag.
      </Text>
      {!saved && (
        <Text size="small" className="text-ui-fg-muted">Not saved yet: these starting fees apply until you save.</Text>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {sizes.length === 0 ? (
          <Text size="small" className="text-ui-fg-subtle">No gram-weight label sizes yet. Add them in the Labels tab.</Text>
        ) : (
          <div style={grid}>
            <Label size="xsmall" weight="plus">Size</Label>
            <Label size="xsmall" weight="plus">Fee per pack</Label>
            <Label size="xsmall" weight="plus">Owner Stores fee</Label>
            <Label size="xsmall" weight="plus">Our cost</Label>
            <Label size="xsmall" weight="plus">We make</Label>
          </div>
        )}
        {sizes.map((s) => {
          const f = Number(fees[s.id])
          const c = (costs[s.id] ?? "").trim() === "" ? null : Number(costs[s.id])
          const made = c != null && Number.isFinite(f) && Number.isFinite(c) ? f - c : null
          const oRaw = (ownerFees[s.id] ?? "").trim()
          const o = oRaw === "" ? f : Number(oRaw)
          const madeOwner = c != null && Number.isFinite(o) && Number.isFinite(c) ? o - c : null
          const each = (n: number) => `${n < 0 ? "−" : ""}${money(Math.abs(n))}`
          return (
            <div key={s.id} style={grid}>
              <Text size="small">{s.label}</Text>
              <Input type="number" min={0} step="0.01" placeholder="0.00" value={fees[s.id] ?? ""}
                onChange={(e) => setFees((p) => ({ ...p, [s.id]: e.target.value }))} />
              <Input type="number" min={0} step="0.01" placeholder="Same as fee" value={ownerFees[s.id] ?? ""}
                onChange={(e) => setOwnerFees((p) => ({ ...p, [s.id]: e.target.value }))} />
              <Input type="number" min={0} step="0.01" placeholder="Not set" value={costs[s.id] ?? ""}
                onChange={(e) => setCosts((p) => ({ ...p, [s.id]: e.target.value }))} />
              <div style={{ display: "flex", flexDirection: "column" }}>
                <Text size="small" className={made == null ? "text-ui-fg-muted" : made < 0 ? "text-ui-fg-error" : "text-ui-fg-base"}>
                  {made == null ? "—" : `${each(made)} a pack`}
                </Text>
                {madeOwner != null && (
                  <Text size="xsmall" className={madeOwner < 0 ? "text-ui-fg-error" : "text-ui-fg-subtle"}>
                    Owner Stores {each(madeOwner)}
                  </Text>
                )}
              </div>
            </div>
          )
        })}
      </div>
      <div>
        <Button variant="primary" onClick={save} isLoading={saving}>Save pre-pack settings</Button>
      </div>
    </div>
  )
}

const Field = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="flex flex-col gap-1.5">
    <Label size="xsmall" weight="plus">{label}</Label>
    {children}
  </div>
)

export const config = defineRouteConfig({
  label: "MBS Settings",
  icon: GearIcon,
})

export default MbsSettingsPage
