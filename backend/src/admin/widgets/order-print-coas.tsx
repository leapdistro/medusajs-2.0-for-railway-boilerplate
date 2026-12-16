import { defineWidgetConfig } from "@medusajs/admin-sdk"
import { DetailWidgetProps } from "@medusajs/framework/types"
import { Button, Container, Heading, Input, Text, toast } from "@medusajs/ui"
import { useState } from "react"

type OrderLite = { id: string; display_id?: number | null; email?: string | null }

/**
 * Order detail widget — Print Invoice, Print Packing Slip and Print All
 * COAs buttons.
 *
 * Invoice: /admin/orders/:id/invoice redirects to the buyer's own invoice
 * PDF on the storefront with a 30-minute signed link (see that route).
 *
 * Packing slip: /admin/orders/:id/packing-slip, a print-ready page with
 * each item's size, category, tier and quantity (no prices). It opens
 * the print dialog by itself.
 *
 * Opens /admin/orders/:id/coas-bundle in a new tab. The route streams
 * a combined PDF of every unique product's COA from the order (dedup
 * by handle, line-item order, missing-COA silently skipped, image
 * COAs auto-converted to single-page PDFs).
 *
 * The operator hits Cmd-P / Ctrl-P in the new tab to print the
 * stack, or saves the PDF for emailing.
 *
 * Same artifact a buyer would get from /api/account/orders/:id/coas-bundle
 * on the storefront — they share the lib/coa-bundle.ts helper.
 */
const OrderPrintCoasWidget = ({ data }: DetailWidgetProps<OrderLite>) => {
  const orderId = data?.id
  const displayId = data?.display_id

  /* Email Invoice (owner, 2026-12-16): opens a small row with the buyer's
   * email filled in; Send goes as is, or edit / add addresses first
   * (comma separated, up to 5; the first is To, the rest CC). */
  const [emailOpen, setEmailOpen] = useState(false)
  const [to, setTo] = useState(data?.email ?? "")
  const [sending, setSending] = useState(false)

  if (!orderId) return null

  const sendInvoice = async () => {
    const list = to.split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean)
    if (!list.length) { toast.error("Add at least one email address"); return }
    setSending(true)
    try {
      const res = await fetch(`/admin/orders/${orderId}/email-invoice`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: list }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok || !json?.ok) throw new Error(json?.message ?? `HTTP ${res.status}`)
      toast.success(`Invoice ${json.invoiceNumber} emailed to ${json.sentTo.join(", ")}`)
      setEmailOpen(false)
    } catch (e: any) {
      toast.error(`Invoice not sent: ${e?.message ?? "unknown error"}`)
    } finally {
      setSending(false)
    }
  }

  const href = `/admin/orders/${orderId}/coas-bundle`
  const slipHref = `/admin/orders/${orderId}/packing-slip`
  const invoiceHref = `/admin/orders/${orderId}/invoice`
  const label = displayId != null ? `Order #${displayId}` : "this order"

  return (
    <Container className="divide-y p-0">
      <div className="px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div style={{ flex: "1 1 240px" }}>
          <Heading level="h2">Print</Heading>
          <Text size="small" className="text-ui-fg-subtle">
            Invoice, packing slip and lab reports for {label}. Email Invoice sends the invoice PDF.
          </Text>
        </div>
        <div className="flex flex-wrap gap-2">
          <a href={invoiceHref} target="_blank" rel="noopener noreferrer">
            <Button variant="secondary">Print Invoice</Button>
          </a>
          <Button variant="secondary" onClick={() => setEmailOpen((o) => !o)} disabled={sending}>
            Email Invoice
          </Button>
          <a href={slipHref} target="_blank" rel="noopener noreferrer">
            <Button variant="secondary">Print Packing Slip</Button>
          </a>
          <a href={href} target="_blank" rel="noopener noreferrer">
            <Button variant="primary">Print All COAs</Button>
          </a>
        </div>
      </div>
      {emailOpen ? (
        <div className="px-6 py-4" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <Text size="small" weight="plus">Email the invoice PDF to</Text>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <div style={{ flex: "1 1 260px" }}>
              <Input
                value={to}
                onChange={(e) => setTo(e.target.value)}
                placeholder="buyer@store.com, owner@store.com"
                onKeyDown={(e) => { if (e.key === "Enter") sendInvoice() }}
              />
            </div>
            <Button variant="primary" onClick={sendInvoice} isLoading={sending}>Send</Button>
            <Button variant="transparent" onClick={() => setEmailOpen(false)} disabled={sending}>Cancel</Button>
          </div>
          <Text size="xsmall" className="text-ui-fg-muted">
            Filled with the order&apos;s email. Change it or add more, separated by commas (up to 5; the first gets it, the rest are copied).
          </Text>
        </div>
      ) : null}
    </Container>
  )
}

export const config = defineWidgetConfig({
  zone: "order.details.before",
})

export default OrderPrintCoasWidget
