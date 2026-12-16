import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { sendInvoiceEmail } from "../../../../../modules/email-notifications/lib/invoice-email"

/**
 * POST /admin/orders/:id/email-invoice  { to?: string[] }
 *
 * Emails the order's invoice PDF (same as Print Invoice). `to` left out =
 * the order's email; otherwise up to 5 addresses, the first as To and the
 * rest as CC.
 */
export async function POST(req: MedusaRequest, res: MedusaResponse) {
  const body = (req.body ?? {}) as { to?: unknown }
  const result = await sendInvoiceEmail(req.scope, req.params.id, body.to)
  if (result.ok === false) return res.status(result.status).json({ ok: false, message: result.message })
  return res.json(result)
}
