import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { checkReservations } from "../lib/reservation-check"

/**
 * After any order edit, clear the reservations Medusa's confirm left on lines
 * that are already fulfilled. Its Edit Order re-reserves an edited line's full
 * quantity even when it has shipped, and nothing would ever clear it (the
 * stock then shows short or sold out). Edit Line Prices has its own confirm
 * and leaves stock alone; this covers Medusa's own Edit Order. The hourly
 * job (jobs/reservation-check.ts) also catches anything missed here.
 */
export default async function orderEditReservations({ event, container }: SubscriberArgs<{ order_id?: string }>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const orderId = event.data?.order_id
  if (!orderId) return
  try {
    await checkReservations(container, { orderId, log: { info: (m) => logger.info(m), warn: (m) => logger.warn(m) } })
  } catch (e: any) {
    logger.warn(`[reservation-check] after edit of order ${orderId}: ${e?.message}`)
  }
}

export const config: SubscriberConfig = {
  event: "order-edit.confirmed",
}
