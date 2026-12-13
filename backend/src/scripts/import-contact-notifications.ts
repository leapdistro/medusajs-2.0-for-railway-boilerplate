import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { ExecArgs } from "@medusajs/framework/types"
import { parseContactNotice } from "../lib/messages/import"
import { createContactThread, messagesService } from "../lib/messages/threads"

/**
 * One-off: copies contact-form messages that arrived before Admin →
 * Messages existed (they live only as bell notices) into Messages, so
 * they can be answered from there. Bell notices cut the message at 300
 * characters; those keep the "…" and a note.
 *
 * Dry run by default (lists what it would add). APPLY=1 writes.
 * Skips a notice already imported (same email, subject and time) and
 * notices that don't parse. The bell notices are left as they are.
 *
 *   pnpm medusa exec ./src/scripts/import-contact-notifications.ts
 *   APPLY=1 pnpm medusa exec ./src/scripts/import-contact-notifications.ts
 */
export default async function importContactNotifications({ container }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const pg: any = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const apply = process.env.APPLY === "1"

  const { rows } = await pg.raw(
    `select id, data, created_at from notification
      where channel = 'feed' and data->>'title' like 'New contact:%'
      order by created_at asc`,
  )
  logger.info(`[import-contacts] ${rows.length} contact notice(s) in the bell`)

  const svc = messagesService(container)
  let added = 0
  for (const r of rows) {
    const c = parseContactNotice(String(r.data?.title ?? ""), String(r.data?.description ?? ""))
    if (!c) { logger.warn(`[import-contacts] skipped ${r.id}: couldn't read it`); continue }
    const at = new Date(r.created_at).toISOString()
    /* Imported threads keep the notice's time; a message that also came
     * through the new contact route lands within seconds of its notice. */
    const dup = (await svc.listMessageThreads({ email: c.email, subject: c.subject }, { take: 20 }))
      .find((t: any) => Math.abs(new Date(t.created_at).getTime() - new Date(r.created_at).getTime()) < 120_000)
    if (dup) { logger.info(`[import-contacts] already in Messages: ${c.subject} — ${c.email}`); continue }

    logger.info(`[import-contacts] ${apply ? "adding" : "would add"}: ${at.slice(0, 10)} ${c.subject} — ${c.name} <${c.email}>${c.truncated ? " (shortened by the bell)" : ""}`)
    if (!apply) continue
    const message = c.truncated
      ? `${c.message}\n\n(Shortened: the bell kept only the first 300 characters. The full message is in the wholesale@hempmbs.com inbox.)`
      : c.message
    await createContactThread(container, { ...c, message, source: "import", at })
    added++
  }
  logger.info(apply ? `[import-contacts] added ${added}` : "[import-contacts] dry run: nothing written (APPLY=1 to write)")
}
