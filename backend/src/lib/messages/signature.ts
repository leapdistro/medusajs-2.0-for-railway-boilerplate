import { Modules } from "@medusajs/framework/utils"
import { MBS_SETTINGS_MODULE } from "../../modules/mbs-settings"

/**
 * Email signature on replies from Admin → Messages (owner, 2026-12-13).
 *
 * Personal lines (sign-off, name, title, direct phone) are each admin's
 * own, saved on `user.metadata.mbs_signature` and edited from the
 * Messages page ("My signature"). Company lines are shared: the phone and
 * email come from MBS Settings → Contact Info (`contact_info`), the
 * website and apply link from STOREFRONT_URL, so they change in one place.
 */

export type PersonalSignature = {
  signoff: string
  name: string
  title: string
  phone: string
}

export type CompanySignature = {
  company: string
  location: string
  phone: string | null
  email: string
  website: string
  websiteUrl: string
  applyUrl: string
}

export type Signature = PersonalSignature & { company: CompanySignature }

const LIMITS: Record<keyof PersonalSignature, number> = { signoff: 40, name: 80, title: 80, phone: 40 }
export const DEFAULT_SIGNOFF = "Thanks,"
/** Same place line as the email footer (templates/base.tsx). */
const COMPANY = "Mind Body Spirit"
const LOCATION = "Stafford, TX"

const oneLine = (v: unknown, max: number) =>
  String(v ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max)

/** Cleans what the admin typed (or what's stored); never throws. */
export function cleanPersonal(raw: unknown): Partial<PersonalSignature> {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const out: Partial<PersonalSignature> = {}
  for (const k of Object.keys(LIMITS) as (keyof PersonalSignature)[]) {
    if (k in r) out[k] = oneLine(r[k], LIMITS[k])
  }
  return out
}

/** Name from the admin account when they haven't typed one. */
export const accountName = (user: any) =>
  [user?.first_name, user?.last_name].map((s) => String(s ?? "").trim()).filter(Boolean).join(" ")

export function personalFor(user: any): PersonalSignature {
  const saved = cleanPersonal(user?.metadata?.mbs_signature)
  return {
    signoff: saved.signoff ?? DEFAULT_SIGNOFF,
    name: saved.name || accountName(user),
    title: saved.title ?? "",
    phone: saved.phone ?? "",
  }
}

export async function companySignature(container: any): Promise<CompanySignature> {
  let contact: { support_email?: string; support_phone?: string } = {}
  try {
    const settings: any = container.resolve(MBS_SETTINGS_MODULE)
    contact = ((await settings.getSetting("contact_info", {})) ?? {}) as typeof contact
  } catch { /* defaults below */ }
  const base = (process.env.STOREFRONT_URL || "https://www.hempmbs.com").replace(/\/+$/, "")
  return {
    company: COMPANY,
    location: LOCATION,
    phone: contact.support_phone?.trim() || null,
    email: contact.support_email?.trim() || "wholesale@hempmbs.com",
    website: base.replace(/^https?:\/\//, "").replace(/^www\./, ""),
    websiteUrl: base,
    applyUrl: `${base}/apply`,
  }
}

export async function signatureForUser(container: any, userId: string | null): Promise<Signature> {
  let user: any = null
  if (userId) {
    try { user = await container.resolve(Modules.USER).retrieveUser(userId) } catch { /* team signature */ }
  }
  const personal = user ? personalFor(user) : { signoff: DEFAULT_SIGNOFF, name: "", title: "", phone: "" }
  return { ...personal, company: await companySignature(container) }
}

/** Plain-text version for the email's text part. */
export function signatureText(s: Signature): string {
  const c = s.company
  const lines = [
    s.signoff,
    "",
    s.name || `The ${c.company} team`,
    s.title,
    s.phone ? `Direct: ${s.phone}` : "",
    "",
    `${c.company} · ${c.location}`,
    [c.phone, c.website].filter(Boolean).join(" · "),
    c.email,
    `Apply for wholesale: ${c.applyUrl}`,
  ]
  /* Drop empty personal lines but keep the blank separators. */
  return lines
    .filter((l, i) => l !== "" || i === 1 || i === 5)
    .join("\n")
    .replace(/^\n+/, "")
}
