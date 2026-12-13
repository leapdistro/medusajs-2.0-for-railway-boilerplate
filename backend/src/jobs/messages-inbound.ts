import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaContainer } from "@medusajs/framework/types"
import { pollInbound } from "../lib/messages/inbound"

/** Brings answers to Admin → Messages replies into their conversations
 *  (lib/messages/inbound.ts). Errors are logged at most once an hour. */
let lastWarnAt = 0
export default async function messagesInbound(container: MedusaContainer) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const log = { info: (m: string) => logger.info(m), warn: (m: string) => logger.warn(m) }
  try {
    const n = await pollInbound(container, log)
    if (n) logger.info(`[messages] stored ${n} received repl${n === 1 ? "y" : "ies"}`)
  } catch (e: any) {
    if (Date.now() - lastWarnAt > 3_600_000) {
      lastWarnAt = Date.now()
      logger.warn(`[messages] inbound pass failed: ${e?.message}`)
    }
  }
}

export const config = {
  name: "messages-inbound",
  schedule: "* * * * *",
}
