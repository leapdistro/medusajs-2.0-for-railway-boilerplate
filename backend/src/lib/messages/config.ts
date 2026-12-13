/**
 * Admin → Messages settings, all from env with working defaults.
 *
 *   MESSAGES_FROM_EMAIL     From on replies typed in admin.
 *                           Default "Mind Body Spirit <wholesale@hempmbs.com>"
 *                           (hempmbs.com is verified for sending in Resend).
 *   MESSAGES_REPLY_DOMAIN   Receiving-only Resend domain. Replies carry
 *                           Reply-To t-<token>@<domain>; answers to it come
 *                           back into the thread. Default reply.hempmbs.com.
 *   MESSAGES_TEAM_EMAIL     Gets an alert when someone answers. Default
 *                           wholesale@hempmbs.com.
 *   MESSAGES_RESEND_API_KEY Optional. Reading received email needs a
 *                           full-access key; a sending-only RESEND_API_KEY
 *                           gets 401 restricted_api_key.
 */
export function messagesConfig() {
  const domain = (process.env.MESSAGES_REPLY_DOMAIN || "reply.hempmbs.com").trim().toLowerCase()
  /* Same source as BACKEND_URL in lib/constants (not imported: that file
   * asserts the database settings on load). */
  const backend = process.env.BACKEND_PUBLIC_URL ?? process.env.RAILWAY_PUBLIC_DOMAIN_VALUE ?? "http://localhost:9000"
  const base = backend.startsWith("http") ? backend : `https://${backend}`
  return {
    from: process.env.MESSAGES_FROM_EMAIL?.trim() || "Mind Body Spirit <wholesale@hempmbs.com>",
    replyDomain: domain,
    teamEmail: process.env.MESSAGES_TEAM_EMAIL?.trim() || "wholesale@hempmbs.com",
    apiKey: process.env.MESSAGES_RESEND_API_KEY || process.env.RESEND_API_KEY || null,
    canSend: !!process.env.RESEND_API_KEY && !!(process.env.RESEND_FROM_EMAIL || process.env.RESEND_FROM),
    adminUrl: (threadId?: string) =>
      `${base.replace(/\/$/, "")}/app/messages${threadId ? `?thread=${threadId}` : ""}`,
  }
}

export const replyAddress = (token: string) => `t-${token}@${messagesConfig().replyDomain}`
