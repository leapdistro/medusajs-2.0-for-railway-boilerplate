import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/**
 * GET /store/mbs/products/moved?handle=exotic-gelato → { handle: "classic-gelato" }
 * A product whose tier was switched (lib/tier-switch.ts) keeps its old
 * addresses in metadata.previous_handles; the storefront product page
 * and /coa/<slug> (printed label QR codes) redirect through this.
 * { handle: null } when no live product had that address.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const handle = String((req.query as any)?.handle ?? "").trim().slice(0, 200)
  if (!handle) return res.json({ handle: null })
  const pg: any = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const { rows } = await pg.raw(
    `select handle from product
      where deleted_at is null and status = 'published'
        and jsonb_typeof(metadata->'previous_handles') = 'array'
        and metadata->'previous_handles' @> jsonb_build_array(?::text)
      order by updated_at desc limit 1`,
    [handle],
  )
  res.setHeader("Cache-Control", "public, max-age=60")
  res.json({ handle: rows[0]?.handle ?? null })
}
