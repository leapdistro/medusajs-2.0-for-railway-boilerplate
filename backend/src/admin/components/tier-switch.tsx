import { Badge, Button, Drawer, Text, toast } from "@medusajs/ui"
import { useEffect, useState, type ReactNode } from "react"

/**
 * "Change tier" for a received product (lib/tier-switch.ts): pick the new
 * tier, see everything that changes (SKUs, prices, QuickBooks item,
 * receiving lines, web address), confirm. On the receiving Saved screen
 * and Receiving History. `reprint` is shown after a switch (the shelf
 * label print button), since labels already printed show the old tier.
 */

type Plan = {
  title: string
  from: { key: string; label: string }
  to: { key: string; label: string }
  handle: { from: string; to: string }
  baseSku: { from: string; to: string }
  variants: Array<{ label: string; sku: { from: string; to: string }; price: { from: number | null; to: number }; shipping: { fromCents: number | null; toCents: number | null } }>
  qbo: { status: "rename"; name: { from: string; to: string } } | { status: "none" | "not-connected" }
  history: Array<{ id: string; invoice: string; lines: number; billed: boolean }>
  warnings: string[]
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    credentials: "include",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err: any = new Error(typeof json?.message === "string" ? json.message : `Request failed (${res.status})`)
    err.existing = json?.existing
    throw err
  }
  return json as T
}

type Combine = {
  /** moved: what this receiving brought in (what moves). kept: the product stays listed. */
  source: { title: string; handle: string; tier: string; stocked: number; moved: number; remaining: number; kept: boolean; unit: string; landed: number | null }
  target: { title: string; handle: string; tier: string; stocked: number; landed: number | null }
  landedAfter: number | null
  attributes: Record<string, { from: any; to: any }>
  /** billWas: the Bill the receiving pointed at, deleted in QuickBooks since. */
  history: { invoice: string; lines: number; billId: string | null; billWas?: string }
  qbo: { status: "repoint"; billId: string; target: { id: string; name: string } | { create: true; name: string }; lineIds: string[] } | { status: "none" | "not-connected" | "not-pushed" | "bill-gone" }
}

const ATTR_LABEL: Record<string, string> = {
  coa_url: "COA", batch_id: "Batch", thca_percent: "THCa", total_cannabinoids_percent: "Total cannabinoids",
  cbd_percent: "CBD", cbg_percent: "CBG", d9_percent: "Δ9-THC", thcp_percent: "THCp", potency: "Potency",
}

const money = (n: number | null) => (n == null ? "—" : `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`)
const cell = { padding: "6px 8px", borderTop: "1px solid #E5E1D6", fontSize: 12, verticalAlign: "top" as const }

export function TierSwitchButton({ productId, tierLabel, historyId, onDone, reprint }: {
  productId: string
  tierLabel?: string | null
  /** The receiving this is opened from (needed to add to an existing product). */
  historyId?: string
  onDone?: () => void
  reprint?: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [opts, setOpts] = useState<{ from: { key: string; label: string } | null; tiers: Array<{ key: string; label: string }>; reason?: string } | null>(null)
  const [to, setTo] = useState<string>("")
  const [plan, setPlan] = useState<Plan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const [existing, setExisting] = useState<{ id: string; title: string; handle: string } | null>(null)
  const [combine, setCombine] = useState<Combine | null>(null)
  /* The "it already exists in that tier" explanation, so a later failure
   * in the same box reads as an error and not as more explanation. */
  const [existingNote, setExistingNote] = useState<string | null>(null)

  const start = async () => {
    setOpen(true); setPlan(null); setError(null); setTo(""); setDone(null); setOpts(null); setExisting(null); setCombine(null)
    try { setOpts(await call(`/admin/mbs/tier-switch?productId=${encodeURIComponent(productId)}`)) }
    catch (e: any) { setError(e?.message ?? "Couldn't load the tiers") }
  }
  const preview = async (key: string) => {
    setTo(key); setPlan(null); setError(null); setExisting(null); setCombine(null)
    if (!key) return
    setBusy(true)
    try { setPlan((await call<{ plan: Plan }>("/admin/mbs/tier-switch", { productId, to: key })).plan) }
    catch (e: any) { setError(e?.message ?? "Couldn't check the switch"); setExisting(e?.existing ?? null); setExistingNote(e?.existing ? (e?.message ?? null) : null) }
    finally { setBusy(false) }
  }
  const previewCombine = async () => {
    setBusy(true); setError(null)
    try { setCombine((await call<{ combine: Combine }>("/admin/mbs/tier-switch", { productId, to, combine: true, historyId })).combine) }
    catch (e: any) { setError(e?.message ?? "Couldn't check adding to the existing one") }
    finally { setBusy(false) }
  }
  const confirmCombine = async () => {
    if (!combine) return
    setBusy(true); setError(null)
    try {
      const r = await call<{ note: string }>("/admin/mbs/tier-switch", { productId, to, combine: true, historyId, confirm: true })
      toast.success(`Added to ${combine.target.title} (${combine.target.tier})`)
      setDone(r.note)
      onDone?.()
    } catch (e: any) {
      setError(e?.message ?? "It failed")
    } finally { setBusy(false) }
  }
  const confirm = async () => {
    if (!plan) return
    setBusy(true); setError(null)
    try {
      const r = await call<{ qbo: string }>("/admin/mbs/tier-switch", { productId, to: plan.to.key, from: plan.from.key, confirm: true })
      toast.success(`${plan.title} is now ${plan.to.label}`)
      setDone(r.qbo)
      onDone?.()
    } catch (e: any) {
      setError(e?.message ?? "The switch failed")
    } finally { setBusy(false) }
  }

  return (
    <>
      <span style={{ whiteSpace: "nowrap" }}>
        {tierLabel ? <span style={{ marginRight: 6 }}>{tierLabel}</span> : null}
        <button type="button" className="text-ui-fg-interactive txt-compact-small" onClick={start}>Change tier</button>
      </span>
      <Drawer open={open} onOpenChange={setOpen}>
        <Drawer.Content>
          <Drawer.Header><Drawer.Title>Change tier</Drawer.Title></Drawer.Header>
          <Drawer.Body className="flex flex-col gap-4 overflow-y-auto">
            {!opts && !error ? <Text size="small">Loading…</Text> : null}
            {opts && !opts.from ? <Text size="small" className="text-ui-fg-error">{opts.reason ?? "This product's tier can't be changed."}</Text> : null}

            {opts?.from && !done ? (
              <>
                <Text size="small">Now: <b>{opts.from.label}</b>. Move to:</Text>
                <div className="flex flex-wrap gap-2">
                  {opts.tiers.map((t) => (
                    <Button key={t.key} size="small" variant={to === t.key ? "primary" : "secondary"} disabled={busy} onClick={() => preview(t.key)}>
                      {t.label}
                    </Button>
                  ))}
                  {!opts.tiers.length ? <Text size="small" className="text-ui-fg-subtle">No other tier sells the same sizes.</Text> : null}
                </div>
              </>
            ) : null}

            {busy && !plan && to ? <Text size="small">Checking…</Text> : null}
            {error && !existing ? <Text size="small" className="text-ui-fg-error">{error}</Text> : null}
            {existing && !combine && !done ? (
              <div className="flex flex-col gap-2 rounded-lg border border-ui-border-base px-3 py-3">
                <Text size="small" className={existingNote && error !== existingNote ? "text-ui-fg-error" : undefined}>{error}</Text>
                {historyId
                  ? <div><Button size="small" variant="secondary" isLoading={busy} onClick={previewCombine}>Add to the existing {existing.title}</Button></div>
                  : <Text size="small" className="text-ui-fg-subtle">Open this from the receiving's page to add it to the existing one.</Text>}
              </div>
            ) : null}
            {existing && error && combine ? <Text size="small" className="text-ui-fg-error">{error}</Text> : null}

            {combine && !done ? (
              <div className="flex flex-col gap-3">
                <Text size="small" weight="plus">What changes: this receiving&rsquo;s {combine.source.moved} {combine.source.unit} of {combine.source.title} {combine.source.tier} → added to {combine.target.title} {combine.target.tier}</Text>
                <ul className="txt-compact-small" style={{ paddingLeft: 18, listStyle: "disc", display: "flex", flexDirection: "column", gap: 4 }}>
                  <li>Stock: {combine.target.tier} {combine.target.stocked} + {combine.source.moved} = <b>{combine.target.stocked + combine.source.moved}</b>; {combine.source.tier} {combine.source.stocked} − {combine.source.moved} = <b>{combine.source.remaining}</b>.</li>
                  <li>Landed cost of the {combine.target.tier} one: {money(combine.target.landed)} → <b>{money(combine.landedAfter)}</b> a unit (Owner Stores prices follow).</li>
                  {Object.keys(combine.attributes).length
                    ? <li>Lab data from this receiving: {Object.entries(combine.attributes).map(([k, v]) => `${ATTR_LABEL[k] ?? k} ${v.from ?? "—"} → ${k === "coa_url" ? "this COA" : v.to}`).join(" · ")}.</li>
                    : null}
                  <li>
                    QuickBooks: {combine.qbo.status === "repoint"
                      ? <>Bill {combine.qbo.billId}: {combine.qbo.lineIds.length} line(s) move to {"create" in combine.qbo.target ? <>a new item for <b>{combine.qbo.target.name}</b> (it has none yet)</> : <b>{combine.qbo.target.name}</b>}. Quantities and amounts stay.</>
                      : combine.qbo.status === "not-pushed" ? <>this Bill isn't pushed yet; it will push to the {combine.target.tier} item.</>
                      : combine.qbo.status === "bill-gone" ? <>Bill {combine.history.billWas} was deleted in QuickBooks and no other Bill carries this invoice number, so nothing moves there. This receiving will read as not pushed: push it again from its page afterwards.</>
                      : combine.qbo.status === "none" ? <>nothing to change.</> : <>not connected.</>}
                    {combine.history.billWas && combine.history.billId
                      ? <> This receiving pointed at Bill {combine.history.billWas}, which was deleted in QuickBooks; Bill {combine.history.billId} carries its invoice number and is used from now on.</>
                      : null}
                  </li>
                  <li>Receiving {combine.history.invoice}: {combine.history.lines} line(s) now show {combine.target.title} {combine.target.tier}.</li>
                  {combine.source.kept
                    ? <li>The {combine.source.tier} {combine.source.title} stays listed with {combine.source.remaining} {combine.source.unit}: it has stock or history from another receiving. Check its COA and batch still fit what is left; today&rsquo;s receiving set them.</li>
                    : <li>The {combine.source.tier} {combine.source.title} is removed. Its past orders keep it, and /{combine.source.handle} redirects to the {combine.target.tier} one.</li>}
                </ul>
              </div>
            ) : null}

            {plan && !done ? (
              <div className="flex flex-col gap-3">
                <Text size="small" weight="plus">What changes: {plan.title}, {plan.from.label} → {plan.to.label}</Text>
                <table style={{ borderCollapse: "collapse", width: "100%" }}>
                  <thead>
                    <tr><th style={{ ...cell, textAlign: "left" }}>Size</th><th style={{ ...cell, textAlign: "left" }}>SKU</th><th style={{ ...cell, textAlign: "right" }}>Default price</th><th style={{ ...cell, textAlign: "right" }}>Shipping</th></tr>
                  </thead>
                  <tbody>
                    {plan.variants.map((v) => (
                      <tr key={v.sku.from}>
                        <td style={cell}>{v.label}</td>
                        <td style={{ ...cell, fontFamily: "monospace" }}>{v.sku.from}<br />→ {v.sku.to}</td>
                        <td style={{ ...cell, textAlign: "right" }}>{money(v.price.from)} → <b>{money(v.price.to)}</b></td>
                        <td style={{ ...cell, textAlign: "right" }}>{money(v.shipping.fromCents == null ? null : v.shipping.fromCents / 100)} → {money(v.shipping.toCents == null ? null : v.shipping.toCents / 100)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <ul className="txt-compact-small" style={{ paddingLeft: 18, listStyle: "disc", display: "flex", flexDirection: "column", gap: 4 }}>
                  <li>
                    QuickBooks: {plan.qbo.status === "rename"
                      ? <>the same item <b>{plan.qbo.name.from}</b>{plan.qbo.name.to !== plan.qbo.name.from ? <> is renamed <b>{plan.qbo.name.to}</b></> : null}, SKU {plan.baseSku.to}, under {plan.to.label}. Stock and past bills stay on it.</>
                      : plan.qbo.status === "none"
                        ? <>no item yet; the next push makes it with SKU {plan.baseSku.to}.</>
                        : <>not connected; nothing changes there.</>}
                  </li>
                  <li>Chain of Stores, Low Volume and Distro prices switch to {plan.to.label}&rsquo;s; Owner Stores stays at cost plus markup.</li>
                  <li>Web address: /{plan.handle.from} → /{plan.handle.to} (the old address and printed COA codes redirect).</li>
                  <li>Receiving history: {plan.history.reduce((n, h) => n + h.lines, 0)} line(s) on {plan.history.map((h) => h.invoice).join(", ") || "—"} show {plan.to.label}.</li>
                  <li>Orders already placed and their invoices keep what they were sold as.</li>
                  <li>Stock, photos, COA, lab data and batch don&rsquo;t change.</li>
                </ul>
                {plan.warnings.map((w) => <Badge key={w} color="orange">{w}</Badge>)}
              </div>
            ) : null}

            {done ? (
              <div className="flex flex-col gap-2">
                <Text size="small" weight="plus">{combine ? `Done. ${combine.source.moved} ${combine.source.unit} of ${combine.source.title} were added to the ${combine.target.tier} one.` : `Done. ${plan?.title} is ${plan?.to.label}.`}</Text>
                <Text size="small" className="text-ui-fg-subtle">{done}</Text>
                <Text size="small">Shelf labels already printed still say {combine ? combine.source.tier : plan?.from.label}. Reprint them:</Text>
                {reprint ?? <Text size="small" className="text-ui-fg-subtle">Print labels from this receiving&rsquo;s page.</Text>}
              </div>
            ) : null}
          </Drawer.Body>
          <Drawer.Footer>
            <Drawer.Close asChild><Button size="small" variant="secondary">{done ? "Close" : "Cancel"}</Button></Drawer.Close>
            {!done && combine ? (
              <Button size="small" isLoading={busy} disabled={busy} onClick={confirmCombine}>
                Add to {combine.target.title} {combine.target.tier}
              </Button>
            ) : !done ? (
              <Button size="small" isLoading={busy && !!plan} disabled={!plan || busy} onClick={confirm}>
                {plan ? `Move to ${plan.to.label}` : "Move"}
              </Button>
            ) : null}
          </Drawer.Footer>
        </Drawer.Content>
      </Drawer>
    </>
  )
}

type SavedLine = { strainName: string; tierLabel?: string; productId?: string; action: string }

/** The Saved screen's list: each saved line with its tier and Change tier. */
export function ReceivedTiers({ historyId }: { historyId: string }) {
  const [lines, setLines] = useState<SavedLine[]>([])
  const load = () => {
    fetch(`/admin/receiving/history/${historyId}`, { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => setLines(json?.record?.line_results ?? []))
      .catch(() => {})
  }
  useEffect(load, [historyId])
  const rows = lines.filter((l) => l.productId && l.tierLabel && (l.action === "created" || l.action === "restocked"))
  if (!rows.length) return null
  return (
    <div style={{ marginTop: 20 }}>
      <Text size="small" weight="plus">Tiers</Text>
      <Text size="small" className="text-ui-fg-subtle">Put something in the wrong tier? Change it here; SKUs, prices and QuickBooks follow.</Text>
      <table style={{ borderCollapse: "collapse", marginTop: 8, minWidth: 420 }}>
        <tbody>
          {rows.map((l, i) => (
            <tr key={`${l.productId}-${i}`}>
              <td style={{ ...cell, fontSize: 13 }}>{l.strainName}</td>
              <td style={{ ...cell, fontSize: 13, textAlign: "right" }}>
                <TierSwitchButton productId={l.productId!} tierLabel={l.tierLabel} historyId={historyId} onDone={load} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
