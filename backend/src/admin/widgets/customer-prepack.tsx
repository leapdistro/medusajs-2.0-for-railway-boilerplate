import { defineWidgetConfig } from "@medusajs/admin-sdk"
import { DetailWidgetProps } from "@medusajs/framework/types"
import { Container, Heading, Switch, Text, toast } from "@medusajs/ui"
import { useCallback, useEffect, useState } from "react"

type CustomerLite = {
  id: string
  email?: string
  metadata?: Record<string, any> | null
}

/**
 * Pre-packed flower — a per-buyer switch (owner, 2026-12-17), stored on
 * customer.metadata.prepack_enabled. On, the buyer's product pages offer
 * "Pre-packed for your shelf" on bulk flower: the warehouse weighs their
 * QP / ½ LB / LB into 1g–28g packs, labels them and ships the rest as a
 * bag, for a fee per pack (MBS Settings → Pre-pack). Off by default.
 */
const CustomerPrepackWidget = ({ data }: DetailWidgetProps<CustomerLite>) => {
  const [customer, setCustomer] = useState<CustomerLite | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    if (!data?.id) return
    try {
      const res = await fetch(`/admin/customers/${data.id}?fields=id,email,metadata`, {
        credentials: "include",
        cache: "no-store",
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = await res.json()
      setCustomer(json?.customer ?? null)
    } catch {
      setCustomer(data)
    } finally {
      setLoading(false)
    }
  }, [data])

  useEffect(() => { refresh() }, [refresh])

  const enabled = customer?.metadata?.prepack_enabled === true

  const onToggle = async (checked: boolean) => {
    if (!customer?.id) return
    setBusy(true)
    try {
      const res = await fetch(`/admin/customers/${customer.id}/prepack`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: checked }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json?.message ?? `HTTP ${res.status}`)
      toast.success(
        checked
          ? "Pre-packing on: the buyer can order bulk flower pre-packed"
          : "Pre-packing off: the buyer orders bulk flower only"
      )
      await refresh()
    } catch (e: any) {
      toast.error("Could not update: " + (e?.message ?? "unknown"))
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return (
      <Container className="divide-y p-0">
        <div className="flex items-center justify-between px-6 py-4">
          <div>
            <Heading level="h2">Pre-packed flower</Heading>
            <Text size="small" className="text-ui-fg-muted">Loading…</Text>
          </div>
        </div>
      </Container>
    )
  }

  return (
    <Container className="divide-y p-0">
      <div className="flex items-center justify-between gap-4 px-6 py-4">
        <div>
          <Heading level="h2">Pre-packed flower</Heading>
          <Text size="small" className="text-ui-fg-subtle">
            Off by default. On, this buyer can have QPs, ½ LBs and LBs weighed into
            1g–28g packs, labelled and shipped by us, for the pack fees in MBS Settings → Pre-pack.
          </Text>
          <Text size="small" className="text-ui-fg-muted" style={{ marginTop: 6 }}>
            Current: <strong>{enabled ? "Can order pre-packed" : "Bulk only"}</strong>
          </Text>
        </div>
        <div className="flex items-center gap-2" style={{ minWidth: 180, justifyContent: "flex-end" }}>
          <Text size="small">Pre-pack</Text>
          <Switch checked={enabled} onCheckedChange={onToggle} disabled={busy} />
        </div>
      </div>
    </Container>
  )
}

export const config = defineWidgetConfig({
  zone: "customer.details.before",
})

export default CustomerPrepackWidget
