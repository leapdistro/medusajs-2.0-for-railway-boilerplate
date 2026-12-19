import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { deleteProductsWorkflow } from "@medusajs/medusa/core-flows"
import { MBS_ATTRIBUTES_MODULE } from "../modules/mbs-attributes"
import { QBO_CONNECTION_MODULE } from "../modules/qbo-connection"
import { RECEIVING_HISTORY_MODULE } from "../modules/receiving-history"
import { findOrCreateItem, getDefaultAccounts, itemsBySku, readBill, resolveCategoryChain, updateBillLines } from "./qbo-api"
import { repointReceivingBill, resolveReceivingBill } from "./receiving-bill"
import { TierSwitchError, planTierSwitch, tierOptions, type ExistingProduct } from "./tier-switch"

/**
 * "Add to the existing one" (owner, 2026-12-13): Change tier on a strain
 * that already has a product in the target tier (Grape Jolly Rancher in
 * Classic and in Exotic) moves this receiving's stock into that product
 * instead of making a second one.
 *
 *   - Stock: THIS RECEIVING'S quantity moves to the target's stock item
 *     (owner, 2026-12-18: 17 of today's 24 strains were restocks; moving a
 *     restocked product's whole shelf also moved stock that came in on an
 *     older receiving, whose Bill stayed on the old QuickBooks item). The
 *     target's landed cost becomes the weighted average. Refused unless
 *     all of this receiving's quantity is still on the shelf and free
 *     (nothing sold or held by an open order), so the Bill line moves
 *     whole and QuickBooks matches Medusa unit for unit.
 *   - Lab data: the source's COA / batch / lab figures (this receiving's)
 *     replace the target's where the source has them, as a restock does.
 *   - Receiving: this receiving's lines for the source point at the
 *     target (product, stock item, SKU, tier, address).
 *   - QuickBooks: if this receiving's Bill is pushed, its lines on the
 *     source's item move to the target's item (made, like a Bill push
 *     makes it, if the target never had one). No other change in QBO.
 *     The Bill is checked against QuickBooks first (lib/receiving-bill.ts):
 *     a stored Bill that was deleted there is replaced by the live Bill
 *     with this invoice number, or the receiving goes back to "not pushed".
 *   - The source product: when this receiving is all there is to it (no
 *     other receiving, nothing left on the shelf) it is deleted (soft:
 *     past orders keep it; Medusa's restore brings it back) with its
 *     stock item, and its address is kept on the target so old links and
 *     printed COA codes redirect. Otherwise it stays listed with what is
 *     left: it is still a real product of its tier.
 *   - Group and Owner prices re-apply (`receiving.tier_changed`).
 *
 * Everything is checked first; QuickBooks changes before Medusa; if a
 * Medusa write fails, the writes made so far and the Bill are put back.
 */

export type CombinePlan = {
  source: {
    id: string; title: string; handle: string; tier: string; inventoryItemId: string; baseSku: string
    /** On the shelf now, and what this receiving brought in (= what moves). */
    stocked: number; moved: number; remaining: number
    /** Stays listed (other stock or another receiving) instead of being removed. */
    kept: boolean
    unit: string
    landed: number | null; attrsId: string | null
  }
  target: { id: string; title: string; handle: string; tier: string; tierKey: string; inventoryItemId: string; baseSku: string; stocked: number; landed: number | null; attrsId: string | null }
  locationId: string
  landedAfter: number | null
  attributes: Record<string, { from: any; to: any }>
  /** billWas: the Bill id the receiving pointed at when QuickBooks no longer has it. */
  history: { id: string; invoice: string; lines: number; billId: string | null; billWas?: string }
  categoryPath: string[]
  profileKey: string
  qbo:
    | { status: "repoint"; billId: string; sourceItemId: string; target: { id: string; name: string } | { create: true; name: string }; lineIds: string[] }
    | { status: "none" | "not-connected" | "not-pushed" | "bill-gone" }
}

const LAB_FIELDS = ["coa_url", "batch_id", "thca_percent", "total_cannabinoids_percent", "cbd_percent", "cbg_percent", "d9_percent", "thcp_percent", "potency"] as const

const n = (v: any): number | null => { const x = Number(v); return Number.isFinite(x) ? x : null }

async function productFacts(query: any, id: string) {
  const { data: [p] } = await query.graph({
    entity: "product",
    fields: [
      "id", "title", "handle", "metadata", "categories.id", "categories.name",
      "variants.id", "variants.inventory_items.inventory.id", "variants.inventory_items.inventory.sku",
      "variants.inventory_items.inventory.metadata",
      "variants.inventory_items.inventory.location_levels.location_id",
      "variants.inventory_items.inventory.location_levels.stocked_quantity",
      "variants.inventory_items.inventory.location_levels.reserved_quantity",
      "product_attributes.*",
    ],
    filters: { id },
  })
  if (!p) throw new TierSwitchError("Product not found.", 404)
  const inv = p.variants?.[0]?.inventory_items?.[0]?.inventory
  if (!inv?.id) throw new TierSwitchError(`"${p.title}" has no stock item linked.`)
  const levels = (inv.location_levels ?? []) as any[]
  return { p, inv, levels }
}

export async function planCombine(container: any, sourceId: string, toKey: string, historyId: string): Promise<CombinePlan> {
  /* The switch's own checks decide that the strain exists in the tier. */
  let existing: ExistingProduct | undefined
  let profileKey = ""
  let categoryPath: string[] = []
  let targetTierLabel = ""
  try {
    await planTierSwitch(container, sourceId, toKey)
  } catch (e: any) {
    if (e instanceof TierSwitchError && e.existing) existing = e.existing
    else throw e
  }
  if (!existing) throw new TierSwitchError("There's no product of this strain in that tier, so use Move instead.")

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const src = await productFacts(query, sourceId)
  const tgt = await productFacts(query, existing.id)
  /* Profile and the target tier's names (for the QBO category path). */
  const opts = await tierOptions(container, sourceId)
  const toTier = opts.tiers.find((x) => x.key === toKey)
  if (!toTier || !opts.profileKey) throw new TierSwitchError(`"${toKey}" isn't a tier this product can move to.`)
  profileKey = opts.profileKey
  targetTierLabel = toTier.label

  const levelAt = (levels: any[], loc: string) => levels.find((l) => l.location_id === loc)
  const locationId = String(src.levels[0]?.location_id ?? tgt.levels[0]?.location_id ?? "")
  if (!locationId) throw new TierSwitchError("Couldn't find the stock location.")
  if (src.levels.length > 1) throw new TierSwitchError(`"${src.p.title}" has stock at more than one location; combine it by hand.`)
  const sLevel = levelAt(src.levels, locationId)
  const tLevel = levelAt(tgt.levels, locationId)
  const sStocked = Number(sLevel?.stocked_quantity ?? 0)
  const tStocked = Number(tLevel?.stocked_quantity ?? 0)
  const reserved = Number(sLevel?.reserved_quantity ?? 0)

  /* This receiving: its lines for the source product, and their quantity. */
  const historySvc: any = container.resolve(RECEIVING_HISTORY_MODULE)
  const record = await historySvc.retrieveReceivingRecord(historyId).catch(() => null)
  if (!record) throw new TierSwitchError("Receiving not found.", 404)
  const lines = ((record.line_results ?? []) as any[]).filter((l) => l.productId === sourceId)
  if (!lines.length) throw new TierSwitchError(`This receiving has no line for "${src.p.title}".`)
  const unit = String(lines[0].poolUnitLabel ?? "units")
  const moved = lines.reduce((t, l) => t + (Number(l.qtyQps) || 0), 0)
  if (!(moved > 0)) throw new TierSwitchError(`This receiving brought in no "${src.p.title}" to move.`)
  /* All of it has to be there and free: the Bill line moves whole, so a
   * partly sold delivery would leave QuickBooks and Medusa apart. */
  const free = Math.max(0, sStocked - reserved)
  if (moved > free) {
    const why = [sStocked < moved ? `${sStocked} left on the shelf` : null, reserved > 0 ? `${reserved} held by open orders` : null].filter(Boolean).join(", ")
    throw new TierSwitchError(
      `This receiving brought in ${moved} ${unit} of "${src.p.title}", but only ${free} can move now (${why}). `
      + `Its tier can be changed only while all ${moved} are still on the shelf and not on an open order.`, 409)
  }
  const remaining = sStocked - moved
  /* Is the source more than this receiving? (Another receiving brought it in too.) */
  const pg: any = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows: otherRows } = await pg.raw(
    `select count(*)::int as n from receiving_record r, jsonb_array_elements(r.line_results) l
      where r.deleted_at is null and r.id <> ? and l->>'productId' = ?`,
    [historyId, sourceId],
  )
  const kept = remaining > 0 || Number(otherRows?.[0]?.n ?? 0) > 0

  const sLanded = n(src.inv.metadata?.landed_per_qp)
  const tLanded = n(tgt.inv.metadata?.landed_per_qp)
  /* What this receiving paid a unit (its lines), else the source's cost. */
  const lineCost = lines.reduce((t, l) => t + (Number(l.qtyQps) || 0) * (Number(l.landedPerQp) || 0), 0)
  const movedLanded = lineCost > 0 ? lineCost / moved : sLanded
  const landedAfter = movedLanded != null || tLanded != null
    ? ((movedLanded ?? tLanded ?? 0) * moved + (tLanded ?? movedLanded ?? 0) * tStocked) / (moved + tStocked)
    : null

  /* Lab data: the source's (this receiving's) where it has a value. */
  const sa = (src.p.product_attributes ?? {}) as Record<string, any>
  const ta = (tgt.p.product_attributes ?? {}) as Record<string, any>
  const attributes: CombinePlan["attributes"] = {}
  for (const f of LAB_FIELDS) {
    if (sa[f] != null && sa[f] !== "" && sa[f] !== ta[f]) attributes[f] = { from: ta[f] ?? null, to: sa[f] }
  }

  categoryPath = [...(lines[0].categoryPath ?? []).slice(0, -1), toTier.medusaName]

  /* QuickBooks: Bill lines on the source's item move to the target's.
   * The receiving's Bill is checked against QuickBooks first. */
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  let qboPlan: CombinePlan["qbo"] = { status: "not-connected" }
  let billId: string | null = record.qbo_bill_id ? String(record.qbo_bill_id) : null
  let billWas: string | undefined
  const qbo: any = container.resolve(QBO_CONNECTION_MODULE)
  const [conn] = await qbo.listQboConnections({}, { take: 1 })
  if (conn) {
    if (!record.qbo_bill_id) {
      qboPlan = { status: "not-pushed" }
    } else {
      let found: Awaited<ReturnType<typeof resolveReceivingBill>>
      let sItems: any[], tItems: any[]
      try {
        ;[sItems, tItems, found] = await Promise.all([
          itemsBySku(qbo, conn, String(src.inv.sku)),
          itemsBySku(qbo, conn, String(tgt.inv.sku)),
          resolveReceivingBill(qbo, conn, record),
        ])
      } catch (e: any) {
        logger.warn(`[tier-combine] QuickBooks read failed (receiving ${record.id}, Bill ${record.qbo_bill_id}): ${e?.message}`)
        throw new TierSwitchError("QuickBooks couldn't be reached just now. Nothing was changed; try again in a minute.", 503)
      }
      if (found.state === "ambiguous") {
        throw new TierSwitchError(
          `QuickBooks no longer has Bill ${found.was} for this receiving, and ${found.ids.length} Bills carry its number ${record.invoice_number} (${found.ids.join(", ")}). `
          + `Delete the extra one in QuickBooks, then try again. Nothing was changed.`, 409)
      }
      if (found.state === "gone") {
        /* Deleted in QuickBooks and nothing took its place: nothing to move
         * there. The receiving goes back to "not pushed". */
        logger.warn(`[tier-combine] receiving ${record.id}: Bill ${found.was} is gone from QuickBooks and no Bill carries ${record.invoice_number}`)
        qboPlan = { status: "bill-gone" }
        billWas = found.was; billId = null
      } else if (found.state === "ok" || found.state === "replaced") {
        const bill = found.bill
        if (found.state === "replaced") {
          logger.warn(`[tier-combine] receiving ${record.id}: Bill ${found.was} is gone from QuickBooks; Bill ${bill.Id} carries ${record.invoice_number}`)
          billWas = found.was
        }
        billId = String(bill.Id)
        const sItem = sItems[0]
        const lineIds = sItem
          ? ((bill?.Line ?? []) as any[])
              .filter((l) => l?.ItemBasedExpenseLineDetail?.ItemRef?.value === String(sItem.Id))
              .map((l) => String(l.Id))
          : []
        qboPlan = !sItem || !lineIds.length
          ? { status: "none" }
          : {
              status: "repoint", billId, sourceItemId: String(sItem.Id), lineIds,
              target: tItems[0] ? { id: String(tItems[0].Id), name: String(tItems[0].Name) } : { create: true, name: existing.title },
            }
      }
    }
  }

  return {
    source: { id: src.p.id, title: src.p.title, handle: src.p.handle, tier: lines[0].tierLabel ?? "", inventoryItemId: src.inv.id, baseSku: String(src.inv.sku), stocked: sStocked, moved, remaining, kept, unit, landed: sLanded, attrsId: sa.id ?? null },
    target: { id: tgt.p.id, title: tgt.p.title, handle: tgt.p.handle, tier: targetTierLabel, tierKey: toKey, inventoryItemId: tgt.inv.id, baseSku: String(tgt.inv.sku), stocked: tStocked, landed: tLanded, attrsId: ta.id ?? null },
    locationId, landedAfter, attributes,
    history: { id: record.id, invoice: record.invoice_number, lines: lines.length, billId, ...(billWas ? { billWas } : {}) },
    categoryPath, profileKey, qbo: qboPlan,
  }
}

export async function applyCombine(container: any, plan: CombinePlan, by: { userId: string | null; name?: string | null }): Promise<{ note: string }> {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const undo: Array<() => Promise<void>> = []
  let note = plan.qbo.status === "repoint" ? ""
    : plan.qbo.status === "not-pushed" ? "The Bill isn't pushed yet; it will push to the existing item."
    : plan.qbo.status === "bill-gone" ? `Bill ${plan.history.billWas} was deleted in QuickBooks, so nothing moved there; this receiving is marked not pushed. Push it again from its page.`
    : "No QuickBooks change needed."

  /* 1. QuickBooks: move the Bill lines to the target's item. */
  if (plan.qbo.status === "repoint") {
    const q = plan.qbo
    const qbo: any = container.resolve(QBO_CONNECTION_MODULE)
    const [conn] = await qbo.listQboConnections({}, { take: 1 })
    if (!conn) throw new TierSwitchError("QuickBooks was disconnected. Nothing was changed.", 503)
    let target: { id: string; name: string }
    try {
      if ("create" in q.target) {
        const bill = await readBill(qbo, conn, q.billId)
        const accounts = await getDefaultAccounts(qbo, conn)
        const parentCategoryId = await resolveCategoryChain(qbo, conn, plan.categoryPath).catch(() => undefined)
        const made = await findOrCreateItem(qbo, conn, plan.target.title, accounts, {
          fallbackName: `${plan.target.title} · ${plan.target.tier}`,
          sku: plan.target.baseSku,
          parentCategoryId,
          invStartDate: String(bill?.TxnDate ?? "").slice(0, 10) || undefined,
        })
        target = { id: made.id, name: made.name }
      } else {
        target = q.target
      }
      const before = await updateBillLines(qbo, conn, q.billId, q.lineIds, target)
      undo.push(async () => { await updateBillLines(qbo, conn, q.billId, q.lineIds, before) })
      note = `QuickBooks Bill ${q.billId}: ${q.lineIds.length} line(s) moved to "${target.name}".`
    } catch (e: any) {
      throw new TierSwitchError(`QuickBooks refused the change (${e?.message ?? "error"}). Nothing was changed.`, 502)
    }
  }

  const inventory: any = container.resolve(Modules.INVENTORY)
  const attrs: any = container.resolve(MBS_ATTRIBUTES_MODULE)
  const productService: any = container.resolve(Modules.PRODUCT)
  const pg: any = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const s = plan.source, t = plan.target
  try {
    /* 2. Stock: this receiving's quantity moves; the rest stays. */
    await inventory.updateInventoryLevels([{ inventory_item_id: t.inventoryItemId, location_id: plan.locationId, stocked_quantity: t.stocked + s.moved }])
    undo.push(() => inventory.updateInventoryLevels([{ inventory_item_id: t.inventoryItemId, location_id: plan.locationId, stocked_quantity: t.stocked }]))
    await inventory.updateInventoryLevels([{ inventory_item_id: s.inventoryItemId, location_id: plan.locationId, stocked_quantity: s.remaining }])
    undo.push(() => inventory.updateInventoryLevels([{ inventory_item_id: s.inventoryItemId, location_id: plan.locationId, stocked_quantity: s.stocked }]))

    /* 3. Target's landed cost (Owner prices are cost + markup). */
    if (plan.landedAfter != null) {
      const [ti] = await inventory.listInventoryItems({ id: t.inventoryItemId }, { take: 1 })
      const metaBefore = { ...(ti?.metadata ?? {}) }
      await inventory.updateInventoryItems({ id: t.inventoryItemId, metadata: { ...metaBefore, landed_per_qp: plan.landedAfter.toFixed(4) } })
      undo.push(() => inventory.updateInventoryItems({ id: t.inventoryItemId, metadata: metaBefore }))
    }

    /* 4. Lab data. */
    const changed = Object.fromEntries(Object.entries(plan.attributes).map(([k, v]) => [k, v.to]))
    if (t.attrsId && Object.keys(changed).length) {
      await attrs.updateProductAttributes({ id: t.attrsId, ...changed })
      undo.push(() => attrs.updateProductAttributes({ id: t.attrsId, ...Object.fromEntries(Object.entries(plan.attributes).map(([k, v]) => [k, v.from])) }))
    }

    /* 5. A log on the target; and, when the source is going away, its
     *    address for redirects. */
    const [tp] = await productService.listProducts({ id: t.id }, { take: 1, select: ["id", "metadata"] })
    const productMetaBefore = { ...(tp?.metadata ?? {}) }
    const meta = { ...productMetaBefore } as Record<string, any>
    const prev = new Set<string>(Array.isArray(meta.previous_handles) ? meta.previous_handles : [])
    if (!s.kept) prev.add(s.handle)
    const log = Array.isArray(meta.tier_changes) ? meta.tier_changes : []
    await productService.updateProducts(t.id, { metadata: {
      ...meta,
      ...(prev.size ? { previous_handles: [...prev] } : {}),
      tier_changes: [...log, { combined_from: s.id, from_tier: s.tier, qty: s.moved, source_kept: s.kept, receiving: plan.history.invoice, at: new Date().toISOString(), by: by.name || by.userId || null }].slice(-20),
    } })
    undo.push(() => productService.updateProducts(t.id, { metadata: productMetaBefore }))

    /* 6. The receiving follows the Bill QuickBooks really has (or none),
     *    and its lines now describe the target. */
    if (plan.history.billWas) {
      const history: any = container.resolve(RECEIVING_HISTORY_MODULE)
      undo.push(await repointReceivingBill(history, plan.history.id, plan.history.billWas, plan.history.billId))
      if (plan.history.billId) note += ` The receiving now points at Bill ${plan.history.billId} (Bill ${plan.history.billWas} was deleted in QuickBooks).`
    }
    const { rows: [rec] } = await pg.raw(`select line_results from receiving_record where id = ?`, [plan.history.id])
    await pg.raw(
      `update receiving_record r
          set line_results = (
            select jsonb_agg(case when l->>'productId' = ? then
                     l || jsonb_build_object('productId', ?::text, 'productHandle', ?::text, 'inventoryItemId', ?::text,
                                             'baseSku', ?::text, 'tier', ?::text, 'tierLabel', ?::text, 'categoryPath', ?::jsonb,
                                             'combinedFrom', ?::text)
                   else l end order by o)
              from jsonb_array_elements(r.line_results) with ordinality as t(l, o)),
              updated_at = now()
        where r.id = ?`,
      [s.id, t.id, t.handle, t.inventoryItemId, t.baseSku, t.tierKey, t.tier, JSON.stringify(plan.categoryPath), s.id, plan.history.id],
    )
    undo.push(async () => { await pg.raw(`update receiving_record set line_results = ?::jsonb where id = ?`, [JSON.stringify(rec.line_results), plan.history.id]) })
  } catch (e: any) {
    logger.error(`[tier-combine] ${s.id} → ${t.id} failed, undoing: ${e?.message}`)
    for (const u of undo.reverse()) {
      try { await u() } catch (e2: any) { logger.error(`[tier-combine] undo step failed: ${e2?.message}`) }
    }
    throw new TierSwitchError(`Adding to the existing one failed and was undone: ${e?.message ?? "error"}`, 500)
  }

  /* 7. Retire the source when this receiving was all there was to it
   *    (soft delete: past orders keep it). After the stock moved, a
   *    failure here is reported, not undone. */
  const issues: string[] = []
  if (!s.kept) {
    try {
      await deleteProductsWorkflow(container).run({ input: { ids: [s.id] } })
      await inventory.softDeleteInventoryItems([s.inventoryItemId])
    } catch (e: any) {
      issues.push(`the ${s.tier} product wasn't removed (${e?.message}); it has no stock, delete it in Products`)
    }
  }
  try {
    const eventBus: any = container.resolve(Modules.EVENT_BUS)
    await eventBus.emit({ name: "receiving.tier_changed", data: { profile_key: plan.profileKey, product_id: t.id } })
  } catch (e: any) {
    issues.push(`prices not re-applied (${e?.message}); use Save & Apply in MBS Settings`)
  }
  logger.info(`[tier-combine] ${s.title}: ${s.moved} ${s.unit} ${s.tier} ${s.id} → ${t.tier} ${t.id} (${s.kept ? `source kept with ${s.remaining}` : "source removed"}); ${note}`)
  return { note: note + (issues.length ? ` Note: ${issues.join("; ")}.` : "") }
}
