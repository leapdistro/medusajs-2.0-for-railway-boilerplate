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
  if (!res.ok) throw new Error(typeof json?.message === "string" ? json.message : `Request failed (${res.status})`)
  return json as T
}

const money = (n: number | null) => (n == null ? "—" : `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`)
const cell = { padding: "6px 8px", borderTop: "1px solid #E5E1D6", fontSize: 12, verticalAlign: "top" as const }

export function TierSwitchButton({ productId, tierLabel, onDone, reprint }: {
  productId: string
  tierLabel?: string | null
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

  const start = async () => {
    setOpen(true); setPlan(null); setError(null); setTo(""); setDone(null); setOpts(null)
    try { setOpts(await call(`/admin/mbs/tier-switch?productId=${encodeURIComponent(productId)}`)) }
    catch (e: any) { setError(e?.message ?? "Couldn't load the tiers") }
  }
  const preview = async (key: string) => {
    setTo(key); setPlan(null); setError(null)
    if (!key) return
    setBusy(true)
    try { setPlan((await call<{ plan: Plan }>("/admin/mbs/tier-switch", { productId, to: key })).plan) }
    catch (e: any) { setError(e?.message ?? "Couldn't check the switch") }
    finally { setBusy(false) }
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
            {error ? <Text size="small" className="text-ui-fg-error">{error}</Text> : null}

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
                <Text size="small" weight="plus">Done. {plan?.title} is {plan?.to.label}.</Text>
                <Text size="small" className="text-ui-fg-subtle">{done}</Text>
                <Text size="small">Shelf labels already printed still say {plan?.from.label}. Reprint them:</Text>
                {reprint ?? <Text size="small" className="text-ui-fg-subtle">Print labels from this receiving&rsquo;s page.</Text>}
              </div>
            ) : null}
          </Drawer.Body>
          <Drawer.Footer>
            <Drawer.Close asChild><Button size="small" variant="secondary">{done ? "Close" : "Cancel"}</Button></Drawer.Close>
            {!done ? (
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
                <TierSwitchButton productId={l.productId!} tierLabel={l.tierLabel} onDone={load} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
