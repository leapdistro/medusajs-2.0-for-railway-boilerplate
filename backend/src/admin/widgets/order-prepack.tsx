import { defineWidgetConfig } from "@medusajs/admin-sdk"
import { DetailWidgetProps } from "@medusajs/framework/types"
import { Badge, Button, Checkbox, Container, Heading, Text, toast } from "@medusajs/ui"
import { useCallback, useEffect, useState } from "react"

type Pack = { id: string; label: string; grams: number; count: number }
type Line = {
  id: string
  product_id: string
  title: string
  size: string
  units: number
  packs: Pack[]
  bags: number
  leftover_grams: number
  grams: number
}
type Job = { lines: Line[]; packed: Record<string, Record<string, boolean>> }

const fmtG = (g: number) => `${Math.round(g * 10) / 10} g`

/**
 * Order page → "Pre-pack" (owner, 2026-12-17): what the buyer chose when
 * they had bulk flower pre-packed (lib/prepack.ts), as the warehouse's job
 * list. One row per strain, tucked away (owner, 2026-12-18: an order with
 * many strains was one long list of sizes): the row shows the strain, its
 * size, how many packs and how far it is packed; opening it shows each pack
 * size with how many to weigh, the grams, a "Print N" button (the same shelf
 * label buyers print, via a 30-minute link, with N labels in one print job,
 * one per page) and a Packed tick, then the leftover bag(s). A lone strain
 * starts open. Ticks are saved on the order. Hidden when the order has no
 * pre-packed line.
 */
const Chevron = ({ open }: { open: boolean }) => (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"
    style={{ flex: "0 0 auto", transform: open ? "rotate(90deg)" : "none", transition: "transform 120ms ease" }}>
    <path d="M4 2l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

const OrderPrepackWidget = ({ data }: DetailWidgetProps<{ id: string }>) => {
  const [job, setJob] = useState<Job | null>(null)
  const [printing, setPrinting] = useState<string | null>(null)
  /* Which strains are open. null until the job loads: then a lone strain
   * opens, and with several all start tucked away. */
  const [open, setOpen] = useState<Set<string> | null>(null)

  const load = useCallback(async () => {
    if (!data?.id) return
    try {
      const r = await fetch(`/admin/orders/${data.id}/prepack`, { credentials: "include", cache: "no-store" })
      const j = await r.json()
      if (r.ok) {
        const lines: Line[] = j.lines ?? []
        setJob({ lines, packed: j.packed ?? {} })
        setOpen((cur) => cur ?? new Set(lines.length === 1 ? [lines[0].id] : []))
      }
    } catch { /* no panel */ }
  }, [data?.id])
  useEffect(() => { load() }, [load])

  if (!job || job.lines.length === 0) return null

  const tick = async (lineId: string, key: string, packed: boolean) => {
    setJob((j) => j && ({ ...j, packed: { ...j.packed, [lineId]: { ...(j.packed[lineId] ?? {}), [key]: packed } } }))
    try {
      const r = await fetch(`/admin/orders/${data.id}/prepack`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ line_id: lineId, key, packed }),
      })
      const j = await r.json()
      if (!r.ok) throw new Error(j?.message ?? `HTTP ${r.status}`)
      setJob((cur) => cur && ({ ...cur, packed: j.packed }))
    } catch (e: any) {
      toast.error("Couldn't save the tick: " + (e?.message ?? "unknown"))
      load()
    }
  }

  const print = async (line: Line, pack: Pack) => {
    const key = `${line.id}:${pack.id}`
    setPrinting(key)
    /* Open the tab inside the click, before the await, or the browser blocks it. */
    const win = window.open("about:blank", "_blank")
    try {
      const r = await fetch(`/admin/mbs/labels/print-link`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productId: line.product_id, unit: pack.id, copies: pack.count }),
      })
      const j = await r.json()
      if (!r.ok || !j?.url) throw new Error(j?.error ?? `HTTP ${r.status}`)
      if (win) win.location.href = j.url
      else window.open(j.url, "_blank")
    } catch (e: any) {
      win?.close()
      toast.error("Couldn't open the label: " + (e?.message ?? "unknown"))
    } finally {
      setPrinting(null)
    }
  }

  const isOpen = (id: string) => !!open?.has(id)
  const toggle = (id: string) => setOpen((cur) => {
    const next = new Set(cur ?? [])
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })
  const allOpen = job.lines.every((l) => isOpen(l.id))

  const totalPacks = job.lines.reduce((s, l) => s + l.packs.reduce((t, p) => t + p.count, 0), 0)
  const totalBags = job.lines.reduce((s, l) => s + l.bags, 0)
  const ticks = job.lines.reduce((s, l) => s + l.packs.length + (l.bags ? 1 : 0), 0)
  const done = job.lines.reduce((s, l) =>
    s + l.packs.filter((p) => job.packed[l.id]?.[p.id]).length + (l.bags && job.packed[l.id]?.bag ? 1 : 0), 0)

  return (
    <Container className="divide-y p-0" style={{ borderLeft: "6px solid #D97706" }}>
      <div className="flex items-center justify-between gap-3 px-6 py-4">
        <div className="flex items-center gap-3">
          <Heading level="h2">Pre-pack</Heading>
          <Badge color="orange" size="2xsmall">
            {job.lines.length} {job.lines.length === 1 ? "strain" : "strains"} · {totalPacks} packs{totalBags ? ` + ${totalBags} ${totalBags === 1 ? "bag" : "bags"}` : ""}
          </Badge>
        </div>
        <div className="flex items-center gap-3">
          <Text size="small" className="text-ui-fg-subtle">{done} of {ticks} packed</Text>
          {job.lines.length > 1 && (
            <Button size="small" variant="transparent"
              onClick={() => setOpen(new Set(allOpen ? [] : job.lines.map((l) => l.id)))}>
              {allOpen ? "Close all" : "Open all"}
            </Button>
          )}
        </div>
      </div>
      {job.lines.map((line) => {
        const shown = isOpen(line.id)
        const linePacks = line.packs.reduce((t, p) => t + p.count, 0)
        const lineTicks = line.packs.length + (line.bags ? 1 : 0)
        const lineDone = line.packs.filter((p) => job.packed[line.id]?.[p.id]).length + (line.bags && job.packed[line.id]?.bag ? 1 : 0)
        return (
        <div key={line.id}>
          <button type="button" onClick={() => toggle(line.id)} aria-expanded={shown} aria-controls={`pp-${line.id}`}
            className="hover:bg-ui-bg-base-hover"
            style={{ display: "flex", alignItems: "center", gap: 12, width: "100%", padding: "12px 24px", textAlign: "left", cursor: "pointer", background: "none", border: 0 }}>
            <span className="text-ui-fg-muted" style={{ display: "inline-flex" }}><Chevron open={shown} /></span>
            <span style={{ flex: "1 1 auto", minWidth: 0 }}>
              <Text size="small" weight="plus" as="span">{line.title}</Text>
              <Text size="small" className="text-ui-fg-subtle" as="span"> · {line.units} × {line.size}</Text>
            </span>
            <Text size="small" className="text-ui-fg-subtle" as="span" style={{ whiteSpace: "nowrap" }}>
              {linePacks} {linePacks === 1 ? "pack" : "packs"}{line.bags ? ` + ${line.bags} ${line.bags === 1 ? "bag" : "bags"}` : ""}
            </Text>
            <Badge color={lineDone === lineTicks ? "green" : lineDone > 0 ? "orange" : "grey"} size="2xsmall">
              {lineDone === lineTicks ? "Packed" : `${lineDone} of ${lineTicks} packed`}
            </Badge>
          </button>
          {shown && (
          <div id={`pp-${line.id}`} className="flex flex-col gap-2" style={{ padding: "0 24px 16px 48px" }}>
          <Text size="small" className="text-ui-fg-subtle">{fmtG(line.grams)} usable</Text>
          <table className="w-full" style={{ borderCollapse: "collapse" }}>
            <thead>
              <tr className="txt-compact-small text-ui-fg-subtle" style={{ textAlign: "left" }}>
                <th scope="col" style={{ width: "22%", padding: "6px 0", fontWeight: 500 }}>Size</th>
                <th scope="col" style={{ width: "16%", padding: "6px 0", fontWeight: 500 }}>Packs</th>
                <th scope="col" style={{ width: "18%", padding: "6px 0", fontWeight: 500 }}>Grams</th>
                <th scope="col" style={{ width: "28%", padding: "6px 0", fontWeight: 500 }}>Labels</th>
                <th scope="col" style={{ width: "16%", padding: "6px 0", fontWeight: 500 }}>Packed</th>
              </tr>
            </thead>
            <tbody className="txt-compact-small">
              {line.packs.map((p) => (
                <tr key={p.id} style={{ borderTop: "1px solid var(--border-base, #E4E4E7)" }}>
                  <td style={{ padding: "8px 0", fontWeight: 600 }}>{p.label}</td>
                  <td style={{ padding: "8px 0" }}>{p.count}</td>
                  <td style={{ padding: "8px 0" }}>{fmtG(p.grams * p.count)}</td>
                  <td style={{ padding: "8px 0" }}>
                    <Button size="small" variant="secondary" isLoading={printing === `${line.id}:${p.id}`} onClick={() => print(line, p)}>
                      Print {p.count}
                    </Button>
                  </td>
                  <td style={{ padding: "8px 0" }}>
                    <Checkbox checked={!!job.packed[line.id]?.[p.id]} onCheckedChange={(v) => tick(line.id, p.id, v === true)}
                      aria-label={`${p.label} packed`} />
                  </td>
                </tr>
              ))}
              {line.bags > 0 && (
                <tr style={{ borderTop: "1px solid var(--border-base, #E4E4E7)" }}>
                  <td style={{ padding: "8px 0", fontWeight: 600 }}>Bag</td>
                  <td style={{ padding: "8px 0" }}>{line.bags}</td>
                  <td style={{ padding: "8px 0" }}>{fmtG(line.leftover_grams)}{line.bags > 1 ? " each" : ""}</td>
                  <td style={{ padding: "8px 0" }} className="text-ui-fg-subtle">Weigh and mark</td>
                  <td style={{ padding: "8px 0" }}>
                    <Checkbox checked={!!job.packed[line.id]?.bag} onCheckedChange={(v) => tick(line.id, "bag", v === true)}
                      aria-label="Bag packed" />
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          </div>
          )}
        </div>
        )
      })}
    </Container>
  )
}

export const config = defineWidgetConfig({
  zone: "order.details.before",
})

export default OrderPrepackWidget
