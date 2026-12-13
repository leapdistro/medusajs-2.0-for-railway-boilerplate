import { model } from "@medusajs/framework/utils"

/**
 * One conversation with someone outside the admin: today a contact-form
 * submission and every reply after it (Admin → Messages).
 *
 * reply_token is the secret part of the Reply-To address on our replies
 * (`t-<token>@reply.hempmbs.com`): an answer sent to that address is
 * matched back to this thread by lib/messages/inbound.ts. Only people who
 * received one of our replies know it.
 *
 * Dates are ISO text, like the marketing module.
 */
export const MessageThread = model.define("mbs_message_thread", {
  id: model.id({ prefix: "mthr" }).primaryKey(),
  source: model.text().default("contact"), // contact | import
  email: model.text(),                     // lower-cased
  name: model.text(),
  company: model.text().nullable(),
  phone: model.text().nullable(),
  subject: model.text(),
  status: model.text().default("open"),    // open | closed
  unread: model.boolean().default(true),
  reply_token: model.text().unique(),
  last_message_at: model.text(),
  last_direction: model.text().default("in"), // in | out
  preview: model.text().default(""),
  message_count: model.number().default(0),
}).indexes([
  { on: ["status", "last_message_at"] },
  { on: ["email"] },
])
