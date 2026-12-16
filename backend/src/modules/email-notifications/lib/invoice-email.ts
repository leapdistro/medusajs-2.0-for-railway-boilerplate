/**
 * Admin "Email Invoice" (owner, 2026-12-16). Fetches the order's invoice
 * PDF from the storefront with a print-link token (the same PDF as Print
 * Invoice and the buyer's My Account download, one layout) and emails it
 * as an attachment. The first address is the To, the rest are CC.
 */
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { printToken } from "../../../lib/print-link"
import { Resend } from "resend"
import { EmailTemplates, generateEmailTemplate } from "../templates"
import { asNumber, formatMoney, loadEmailSettings, pickContactName } from "./order-email-data"

const STOREFRONT_URL = process.env.STOREFRONT_URL || "https://hempmbs.com"
export const INVOICE_EMAIL_MAX_RECIPIENTS = 5
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/

export type InvoiceEmailResult =
  | { ok: true; sentTo: string[]; invoiceNumber: string }
  | { ok: false; status: number; message: string }

/** Cleans the typed list: trims, lower-cases, drops duplicates. */
export function parseRecipients(input: unknown): { list: string[]; bad: string[] } {
  const raw = Array.isArray(input) ? input.map(String) : String(input ?? "").split(/[,;\s]+/)
  const list: string[] = []
  const bad: string[] = []
  for (const r of raw) {
    const e = r.trim().toLowerCase()
    if (!e) continue
    if (!EMAIL_RE.test(e)) bad.push(r.trim())
    else if (!list.includes(e)) list.push(e)
  }
  return { list, bad }
}

export async function sendInvoiceEmail(
  container: any,
  orderId: string,
  recipients?: unknown,
): Promise<InvoiceEmailResult> {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const resendFrom = process.env.RESEND_FROM_EMAIL
  if (!process.env.RESEND_API_KEY || !resendFrom) {
    return { ok: false, status: 500, message: "Email isn't set up on this server (RESEND_API_KEY / RESEND_FROM_EMAIL)." }
  }

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order",
    fields: [
      "id", "display_id", "email", "customer_id", "currency_code", "total", "raw_total", "metadata",
      "billing_address.first_name", "billing_address.last_name",
      "shipping_address.first_name", "shipping_address.last_name",
    ],
    filters: { id: orderId },
  })
  const order = (data as any[])?.[0]
  if (!order) return { ok: false, status: 404, message: "Order not found" }

  const { list, bad } = recipients == null ? parseRecipients(order.email) : parseRecipients(recipients)
  if (bad.length) return { ok: false, status: 400, message: `Not an email address: ${bad.join(", ")}` }
  if (!list.length) return { ok: false, status: 400, message: "Add at least one email address." }
  if (list.length > INVOICE_EMAIL_MAX_RECIPIENTS) {
    return { ok: false, status: 400, message: `At most ${INVOICE_EMAIL_MAX_RECIPIENTS} addresses.` }
  }

  /* The PDF, rendered by the storefront (InvoicePDF). */
  const token = printToken("invoice-link", [orderId])
  if (!token) return { ok: false, status: 500, message: "Invoice links aren't set up on this server (JWT_SECRET missing)." }
  let pdf: Buffer
  let filename = `Invoice-${order.display_id ?? orderId}.pdf`
  try {
    const res = await fetch(
      `${STOREFRONT_URL}/api/account/orders/${encodeURIComponent(orderId)}/invoice?t=${encodeURIComponent(token)}`,
      { cache: "no-store" } as RequestInit,
    )
    const type = res.headers.get("content-type") ?? ""
    if (!res.ok || !type.includes("pdf")) {
      const body = await res.text().catch(() => "")
      throw new Error(`storefront answered ${res.status} ${body.slice(0, 160)}`)
    }
    pdf = Buffer.from(await res.arrayBuffer())
    const m = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")
    if (m) filename = m[1]
  } catch (e: any) {
    logger.warn(`[invoice-email] PDF for order ${orderId} failed: ${e?.message}`)
    return { ok: false, status: 502, message: `Couldn't make the invoice PDF: ${e?.message ?? "unknown error"}` }
  }

  let customer: any = null
  if (order.customer_id) {
    customer = (await container.resolve(Modules.CUSTOMER)
      .listCustomers({ id: [order.customer_id] }, { take: 1 }).catch(() => []))?.[0] ?? null
  }
  const settings = await loadEmailSettings(container)
  const displayId = String(order.display_id ?? order.id)
  const invoiceNumber = filename.replace(/^Invoice-/, "").replace(/\.pdf$/i, "")
  const totalFormatted = formatMoney(asNumber(order.total) || asNumber(order.raw_total), order.currency_code ?? "usd")

  /* Straight to Resend, like the provider does (services/resend.ts):
   * Medusa's notification table has no attachments column, and a PDF
   * doesn't belong in its JSON log anyway. */
  try {
    const result = await new Resend(process.env.RESEND_API_KEY).emails.send({
      from: resendFrom,
      to: list[0],
      ...(list.length > 1 ? { cc: list.slice(1) } : {}),
      replyTo: settings.contact.email,
      subject: `Invoice ${invoiceNumber} for Order #${displayId}`,
      react: generateEmailTemplate(EmailTemplates.ORDER_INVOICE, {
        displayId,
        contactName: pickContactName(order, customer),
        invoiceNumber,
        totalFormatted,
        contactEmail: settings.contact.email,
        contactPhone: settings.contact.phone,
      }) as any,
      attachments: [{ content: pdf.toString("base64"), filename, contentType: "application/pdf" }],
    } as any)
    // The SDK reports a rejection as { error } and doesn't throw.
    if ((result as any)?.error || !(result as any)?.data?.id) {
      throw new Error((result as any)?.error?.message ?? "no message id returned")
    }
  } catch (e: any) {
    logger.warn(`[invoice-email] order ${displayId} email failed: ${e?.message}`)
    return { ok: false, status: 502, message: `The email didn't send: ${e?.message ?? "unknown error"}` }
  }
  logger.info(`[invoice-email] order ${displayId}: invoice ${invoiceNumber} sent to ${list.length} address(es)`)
  return { ok: true, sentTo: list, invoiceNumber }
}
