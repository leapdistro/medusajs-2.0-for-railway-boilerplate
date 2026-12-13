import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { deleteProductsWorkflow } from "@medusajs/medusa/core-flows"
import { MBS_ATTRIBUTES_MODULE } from "../modules/mbs-attributes"
import { QBO_CONNECTION_MODULE } from "../modules/qbo-connection"
import { RECEIVING_HISTORY_MODULE } from "../modules/receiving-history"
import { findOrCreateItem, getDefaultAccounts, itemsBySku, readBill, resolveCategoryChain, updateBillLines } from "./qbo-api"
import { TierSwitchError, planTierSwitch, tierOptions, type ExistingProduct } from "./tier-switch"

/**
 * "Add to the existing one" (owner, 2026-12-13): Change tier on a strain
 * that already has a product in the target tier (Grape Jolly Rancher in
 * Classic and in Exotic) moves this receiving's stock into that product
 * instead of making a second one.
 *
 *   - Stock: all of the source's stock moves to the target's stock item;
 *     the target's landed cost becomes the weighted average. Refused if
 *     any of the source's stock is reserved by an open order.
 *   - Lab data: the source's COA / batch / lab figures (this receiving's)
 *     replace the target's where the source has them, as a restock does.
 *   - Receiving: this receiving's lines for the source point at the
 *     target (product, stock item, SKU, tier, address).
 *   - QuickBooks: if this receiving's Bill is pushed, its lines on the
 *     source's item move to the target's item (made, like a Bill push
 *     makes it, if the target never had one). No other change in QBO.
 *   - The source product is deleted (soft: past orders keep it; Medusa's
 *     restore brings it back) with its stock item; its address is kept
 *     on the target so old links and printed COA codes redirect.
 *   - Group and Owner prices re-apply (`receiving.tier_changed`).
 *
 * Everything is checked first; QuickBooks changes before Medusa; if a
 * Medusa write fails, the writes made so far and the Bill are put back.
 */

export type CombinePlan = {
  source: { id: string; title: string; handle: string; tier: string; inventoryItemId: string; baseSku: string; stocked: number; landed: number | null; attrsId: string | null }
  target: { id: string; title: string; handle: string; tier: string; tierKey: string; inventoryItemId: string; baseSku: string; stocked: number; landed: number | null; attrsId: string | null }
  locationId: string
  landedAfter: number | null
  attributes: Record<string, { from: any; to: any }>
  history: { id: string; invoice: string; lines: number; billId: string | null }
  categoryPath: string[]
  profileKey: string
  qbo:
    | { status: "repoint"; billId: string; sourceItemId: string; target: { id: string; name: string } | { create: true; name: string }; lineIds: string[] }
    | { status: "none" | "not-connected" | "not-pushed" }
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
  const reserved = Number(sLevel?.reserved_quantity ?? 0)
  if (reserved > 0) {
    throw new TierSwitchError(`${reserved} of "${src.p.title}"'s stock is reserved by open orders. Fulfil or cancel them first, then add it to the ${existing.title} in the other tier.`, 409)
  }
  const sStocked = Number(sLevel?.stocked_quantity ?? 0)
  const tStocked = Number(tLevel?.stocked_quantity ?? 0)
  const sLanded = n(src.inv.metadata?.landed_per_qp)
  const tLanded = n(tgt.inv.metadata?.landed_per_qp)
  const landedAfter = sStocked + tStocked > 0 && (sLanded != null || tLanded != null)
    ? ((sLanded ?? tLanded ?? 0) * sStocked + (tLanded ?? sLanded ?? 0) * tStocked) / (sStocked + tStocked)
    : (sLanded ?? tLanded)

  /* Lab data: the source's (this receiving's) where it has a value. */
  const sa = (src.p.product_attributes ?? {}) as Record<string, any>
  const ta = (tgt.p.product_attributes ?? {}) as Record<string, any>
  const attributes: CombinePlan["attributes"] = {}
  for (const f of LAB_FIELDS) {
    if (sa[f] != null && sa[f] !== "" && sa[f] !== ta[f]) attributes[f] = { from: ta[f] ?? null, to: sa[f] }
  }

  /* This receiving: its lines for the source product. */
  const historySvc: any = container.resolve(RECEIVING_HISTORY_MODULE)
  const record = await historySvc.retrieveReceivingRecord(historyId).catch(() => null)
  if (!record) throw new TierSwitchError("Receiving not found.", 404)
  const lines = ((record.line_results ?? []) as any[]).filter((l) => l.productId === sourceId)
  if (!lines.length) throw new TierSwitchError(`This receiving has no line for "${src.p.title}".`)
  categoryPath = [...(lines[0].categoryPath ?? []).slice(0, -1), toTier.medusaName]

  /* QuickBooks: Bill lines on the source's item move to the target's. */
  let qboPlan: CombinePlan["qbo"] = { status: "not-connected" }
  const qbo: any = container.resolve(QBO_CONNECTION_MODULE)
  const [conn] = await qbo.listQboConnections({}, { take: 1 })
  if (conn) {
    if (!record.qbo_bill_id) {
      qboPlan = { status: "not-pushed" }
    } else {
      try {
        const [sItems, tItems, bill] = await Promise.all([
          itemsBySku(qbo, conn, String(src.inv.sku)),
          itemsBySku(qbo, conn, String(tgt.inv.sku)),
          readBill(qbo, conn, String(record.qbo_bill_id)),
        ])
        const sItem = sItems[0]
        if (!sItem) {
          qboPlan = { status: "none" }
        } else {
          const lineIds = ((bill?.Line ?? []) as any[])
            .filter((l) => l?.ItemBasedExpenseLineDetail?.ItemRef?.value === String(sItem.Id))
            .map((l) => String(l.Id))
          if (!lineIds.length) {
            qboPlan = { status: "none" }
          } else {
            qboPlan = {
              status: "repoint", billId: String(record.qbo_bill_id), sourceItemId: String(sItem.Id), lineIds,
              target: tItems[0] ? { id: String(tItems[0].Id), name: String(tItems[0].Name) } : { create: true, name: existing.title },
            }
          }
        }
      } catch (e: any) {
        throw new TierSwitchError(`QuickBooks didn't answer (${e?.message ?? "error"}). Nothing was changed; try again in a minute.`, 503)
      }
    }
  }

  return {
    source: { id: src.p.id, title: src.p.title, handle: src.p.handle, tier: lines[0].tierLabel ?? "", inventoryItemId: src.inv.id, baseSku: String(src.inv.sku), stocked: sStocked, landed: sLanded, attrsId: sa.id ?? null },
    target: { id: tgt.p.id, title: tgt.p.title, handle: tgt.p.handle, tier: targetTierLabel, tierKey: toKey, inventoryItemId: tgt.inv.id, baseSku: String(tgt.inv.sku), stocked: tStocked, landed: tLanded, attrsId: ta.id ?? null },
    locationId, landedAfter, attributes,
    history: { id: record.id, invoice: record.invoice_number, lines: lines.length, billId: record.qbo_bill_id ?? null },
    categoryPath, profileKey, qbo: qboPlan,
  }
}

export async function applyCombine(container: any, plan: CombinePlan, by: { userId: string | null; name?: string | null }): Promise<{ note: string }> {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const undo: Array<() => Promise<void>> = []
  let note = plan.qbo.status === "repoint" ? "" : plan.qbo.status === "not-pushed" ? "The Bill isn't pushed yet; it will push to the existing item." : "No QuickBooks change needed."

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
    /* 2. Stock: target += source, source = 0. */
    await inventory.updateInventoryLevels([{ inventory_item_id: t.inventoryItemId, location_id: plan.locationId, stocked_quantity: t.stocked + s.stocked }])
    undo.push(() => inventory.updateInventoryLevels([{ inventory_item_id: t.inventoryItemId, location_id: plan.locationId, stocked_quantity: t.stocked }]))
    await inventory.updateInventoryLevels([{ inventory_item_id: s.inventoryItemId, location_id: plan.locationId, stocked_quantity: 0 }])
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

    /* 5. Target keeps the source's address for redirects, and a log. */
    const [tp] = await productService.listProducts({ id: t.id }, { take: 1, select: ["id", "metadata"] })
    const productMetaBefore = { ...(tp?.metadata ?? {}) }
    const meta = { ...productMetaBefore } as Record<string, any>
    const prev = new Set<string>(Array.isArray(meta.previous_handles) ? meta.previous_handles : [])
    prev.add(s.handle)
    const log = Array.isArray(meta.tier_changes) ? meta.tier_changes : []
    await productService.updateProducts(t.id, { metadata: {
      ...meta,
      previous_handles: [...prev],
      tier_changes: [...log, { combined_from: s.id, from_tier: s.tier, qty: s.stocked, receiving: plan.history.invoice, at: new Date().toISOString(), by: by.name || by.userId || null }].slice(-20),
    } })
    undo.push(() => productService.updateProducts(t.id, { metadata: productMetaBefore }))

    /* 6. This receiving's lines now describe the target. */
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

  /* 7. Retire the source (soft delete: past orders keep it). After the
   *    stock moved, a failure here is reported, not undone. */
  const issues: string[] = []
  try {
    await deleteProductsWorkflow(container).run({ input: { ids: [s.id] } })
    await inventory.softDeleteInventoryItems([s.inventoryItemId])
  } catch (e: any) {
    issues.push(`the ${s.tier} product wasn't removed (${e?.message}); it has no stock, delete it in Products`)
  }
  try {
    const eventBus: any = container.resolve(Modules.EVENT_BUS)
    await eventBus.emit({ name: "receiving.tier_changed", data: { profile_key: plan.profileKey, product_id: t.id } })
  } catch (e: any) {
    issues.push(`prices not re-applied (${e?.message}); use Save & Apply in MBS Settings`)
  }
  logger.info(`[tier-combine] ${s.title}: ${s.tier} ${s.id} (${s.stocked}) → ${t.tier} ${t.id}; ${note}`)
  return { note: note + (issues.length ? ` Note: ${issues.join("; ")}.` : "") }
}
