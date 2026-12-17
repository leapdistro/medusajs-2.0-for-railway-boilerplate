import { defineWidgetConfig } from "@medusajs/admin-sdk"
import { useEffect, useRef, useState } from "react"

/**
 * Orders list → a "Pre-pack" tag beside the order number (owner,
 * 2026-12-17, from the "Pre-packed flower" mock-up) on every order with a
 * pre-packed line (item metadata.prepack, lib/prepack.ts), so packing jobs
 * stand out in the morning queue. Analytics counts the same orders.
 *
 * Medusa's order table takes no extra content, so, like the QuickBooks
 * column (orders-qbo-column.tsx), this finds each row by its row link and
 * adds a small tag to the order-number cell. Renders nothing in the
 * widget zone itself.
 */
const TAG_STYLE = [
  "display:inline-flex", "align-items:center", "height:20px", "padding:0 6px", "margin-left:8px",
  "border-radius:6px", "background:#FEF3C7", "color:#92400E", "border:1px solid #FCD34D",
  "font:600 11px/1 Inter,system-ui,sans-serif", "white-space:nowrap", "vertical-align:middle",
].join(";")

type Row = { cell: HTMLElement; orderId: string }

/** Tag each pre-packed order's number cell; take stale tags out. */
function place(rows: Row[], prepacked: Record<string, boolean>) {
  for (const { cell, orderId } of rows) {
    const has = cell.querySelector("[data-mbs-prepack]")
    const want = prepacked[orderId] === true
    if (want && !has) {
      const tag = document.createElement("span")
      tag.dataset.mbsPrepack = "1"
      tag.setAttribute("style", TAG_STYLE)
      tag.textContent = "Pre-pack"
      tag.title = "Has a pre-packed line: see the Pre-pack panel on the order"
      const target = (cell.querySelector("div") as HTMLElement | null) ?? cell
      target.appendChild(tag)
    } else if (!want && has) {
      has.remove()
    }
  }
}

const OrdersPrepackTag = () => {
  const [rows, setRows] = useState<Row[]>([])
  const [prepacked, setPrepacked] = useState<Record<string, boolean>>({})
  const prepackedRef = useRef(prepacked)
  prepackedRef.current = prepacked

  useEffect(() => {
    let frame = 0
    const sync = () => {
      frame = 0
      const th = document.querySelector<HTMLElement>('th[data-table-header-id="display_id"]')
      const table = th?.closest("table")
      if (!th || !table) {
        setRows((prev) => (prev.length ? [] : prev))
        return
      }
      const own = (n: Element) => !(n as HTMLElement).dataset.mbsQbo
      const col = Array.from(th.parentElement!.children).filter(own).indexOf(th)
      const next: Row[] = []
      table.querySelectorAll("tbody > tr").forEach((tr) => {
        const cell = Array.from(tr.children).filter(own)[col] as HTMLElement | undefined
        const href = tr.querySelector("a[data-row-link]")?.getAttribute("href") ?? ""
        const orderId = href.match(/\/orders\/([^/?#]+)/)?.[1]
        if (cell && orderId) next.push({ cell, orderId })
      })
      setRows((prev) =>
        prev.length === next.length && prev.every((r, i) => r.cell === next[i].cell && r.orderId === next[i].orderId) ? prev : next,
      )
      /* Medusa may re-render a cell and drop the tag: put it back. */
      place(next, prepackedRef.current)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync) }
    const observer = new MutationObserver((muts) => {
      /* Adding our own tag isn't a change (a removed one is: put it back). */
      if (muts.every((m) => m.removedNodes.length === 0 && [...m.addedNodes].every((n) => (n as HTMLElement).dataset?.mbsPrepack))) return
      schedule()
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["href"] })
    schedule()
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      document.querySelectorAll("[data-mbs-prepack]").forEach((n) => n.remove())
    }
  }, [])

  /* Which orders on screen have a pre-packed line. */
  const idsKey = Array.from(new Set(rows.map((r) => r.orderId))).sort().join(",")
  const seq = useRef(0)
  useEffect(() => {
    if (!idsKey) return
    const ids = idsKey.split(",")
    const mine = ++seq.current
    const qs = new URLSearchParams({ fields: "id,items.metadata", limit: String(ids.length) })
    ids.forEach((id) => qs.append("id[]", id))
    fetch(`/admin/orders?${qs}`, { credentials: "include", cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        if (mine !== seq.current) return
        const next: Record<string, boolean> = {}
        for (const o of (j?.orders ?? []) as any[]) {
          next[o.id] = ((o.items ?? []) as any[]).some((i) => Array.isArray(i?.metadata?.prepack?.packs))
        }
        setPrepacked((prev) => ({ ...prev, ...next }))
      })
      .catch(() => { /* no tags */ })
  }, [idsKey])

  useEffect(() => { place(rows, prepacked) }, [rows, prepacked])

  return null
}

export const config = defineWidgetConfig({
  zone: "order.list.before",
})

export default OrdersPrepackTag
