import { MBS_SETTINGS_MODULE } from "../modules/mbs-settings"

/**
 * Base SKUs renamed by a tier switch (lib/tier-switch.ts), oldest first.
 *
 * Order lines keep the variant SKU they were placed with, so an order
 * placed (or carted) before the switch still says `flo-cbd-exo-…`. The
 * QBO invoice push looks items up by that SKU; without this map it would
 * find nothing and lazy-create a second QBO item under the old SKU. The
 * push follows the map to the current SKU instead (qbo-order-push.ts).
 */
export const SKU_RENAMES_KEY = "sku_renames"

export type SkuRename = { from: string; to: string; product_id: string; at: string }

export async function loadSkuRenames(scope: any): Promise<SkuRename[]> {
  try {
    const settings: any = scope.resolve(MBS_SETTINGS_MODULE)
    const raw = await settings.getSetting(SKU_RENAMES_KEY, [])
    return Array.isArray(raw) ? (raw as SkuRename[]).filter((r) => r?.from && r?.to) : []
  } catch {
    return []
  }
}

/** Follows renames from `sku` to the SKU it has now (A→B→C gives C).
 *  null when it was never renamed. Stops on a loop (C→A after A→C). */
export function currentSkuOf(renames: SkuRename[], sku: string): string | null {
  const next = new Map<string, string>()
  for (const r of renames) next.set(r.from, r.to)
  let cur = sku
  const seen = new Set<string>([cur])
  while (next.has(cur)) {
    cur = next.get(cur)!
    if (seen.has(cur)) break
    seen.add(cur)
  }
  return cur === sku ? null : cur
}

export async function recordSkuRename(scope: any, r: SkuRename): Promise<void> {
  const settings: any = scope.resolve(MBS_SETTINGS_MODULE)
  const list = await loadSkuRenames(scope)
  /* r.to is live again (a switch back, A→B then B→A): it no longer
   * renames to anything, so drop its own entry; orders under B still
   * follow B→A. An older entry from r.from is replaced. */
  const filtered = list.filter((x) => x.from !== r.to && x.from !== r.from)
  filtered.push(r)
  await settings.setSetting(
    SKU_RENAMES_KEY,
    filtered,
    "Base SKUs renamed by a tier switch (old → new). The QuickBooks invoice push follows it for orders placed under the old SKU.",
  )
}
