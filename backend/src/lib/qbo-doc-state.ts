/**
 * Which buyer documents (EIN, resale certificate) are out of date in
 * QuickBooks. Pure: shared by the Push Updates route (lib/customer-to-qbo)
 * and the admin QuickBooks Sync widget.
 */
export type DocKind = "ein" | "license"

export const DOC_KINDS: Record<DocKind, {
  label: string
  idKey: string
  urlKey: string
  current: (m: Record<string, any>) => string | null
  /** Stamped only by an /account upload, never by the apply form. */
  accountUploadedAt: (m: Record<string, any>) => string | null
  filePrefix: string
}> = {
  ein: {
    label: "EIN document",
    idKey: "qbo_ein_attachment_id",
    urlKey: "qbo_ein_attachment_url",
    current: (m) => (typeof m.ein_doc_url === "string" && m.ein_doc_url) || null,
    accountUploadedAt: (m) => (typeof m.ein_doc_uploaded_at === "string" && m.ein_doc_uploaded_at) || null,
    filePrefix: "ein",
  },
  license: {
    label: "Resale certificate",
    idKey: "qbo_license_attachment_id",
    urlKey: "qbo_license_attachment_url",
    // resale_doc_url = the buyer's /account upload, newer than the signup file.
    current: (m) => (typeof m.resale_doc_url === "string" && m.resale_doc_url)
      || (typeof m.license_doc_url === "string" && m.license_doc_url) || null,
    accountUploadedAt: (m) => (typeof m.resale_doc_uploaded_at === "string" && m.resale_doc_uploaded_at) || null,
    filePrefix: "resale-cert",
  },
}

/**
 * Whether the file attached in QBO is out of date. Attachments made since
 * 2026-12-16 record their source URL; older ones are judged by date: an
 * /account upload after the attachments were pushed means a newer file.
 */
export function documentNeedsPush(meta: Record<string, any>, kind: DocKind): boolean {
  const k = DOC_KINDS[kind]
  const current = k.current(meta)
  if (!current) return false
  if (!meta[k.idKey]) return true
  if (typeof meta[k.urlKey] === "string" && meta[k.urlKey]) return meta[k.urlKey] !== current
  const uploadedAt = k.accountUploadedAt(meta)
  if (!uploadedAt) return false
  const pushedAt = meta.qbo_attachments_pushed_at || meta.qbo_pushed_at
  return !pushedAt || Date.parse(uploadedAt) > Date.parse(pushedAt)
}

