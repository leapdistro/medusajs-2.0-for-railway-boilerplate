import { model } from "@medusajs/framework/utils"

/**
 * One message in a thread.
 *
 * direction "in": from the contact form (provider_id null) or an email
 *   reply received through Resend (provider_id = Resend's received-email
 *   id, unique, so the minute poll never stores one twice). `body` is the
 *   reply with the quoted history trimmed; `body_full` keeps the whole text.
 * direction "out": a reply typed in admin. status sending → sent | failed;
 *   provider_id = Resend's sent-email id. sent_by = admin user id.
 */
export const Message = model.define("mbs_message", {
  id: model.id({ prefix: "msg" }).primaryKey(),
  thread_id: model.text(),
  direction: model.text(),               // in | out
  body: model.text(),
  body_full: model.text().nullable(),
  from_email: model.text().nullable(),
  from_name: model.text().nullable(),
  sent_by: model.text().nullable(),
  status: model.text().default("received"), // received | sending | sent | failed
  error: model.text().nullable(),
  provider_id: model.text().nullable(),
  attachments: model.json().nullable(),  // [{ filename, content_type, size }] metadata only
}).indexes([
  { on: ["thread_id", "created_at"] },
  { on: ["provider_id"], unique: true, where: "provider_id IS NOT NULL" },
])
