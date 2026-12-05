import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaContainer } from "@medusajs/framework/types"
import { checkReservations } from "../lib/reservation-check"

/** Hourly: clears reservations left on shipped order lines and corrects
 *  reserved counts that don't match their reservations (lib/reservation-check.ts). */
export default async function reservationCheck(container: MedusaContainer) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    await checkReservations(container, { log: { info: (m) => logger.info(m), warn: (m) => logger.warn(m) } })
  } catch (e: any) {
    logger.warn(`[reservation-check] pass failed: ${e?.message}`)
  }
}

export const config = {
  name: "reservation-check",
  schedule: "17 * * * *",
}
