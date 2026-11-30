import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

/**
 * GET /admin/mbs/storefront → { url }: the storefront's address
 * (STOREFRONT_URL), for admin screens that show a storefront page, e.g.
 * the category Storefront display's live preview (/preview/category).
 */
export const GET = async (_req: MedusaRequest, res: MedusaResponse) => {
  res.json({ url: (process.env.STOREFRONT_URL || "http://localhost:3000").replace(/\/+$/, "") })
}
