import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { MedusaContainer } from "@medusajs/framework/types"
import { rebuildPairStats } from "../lib/cart-ideas"

/** Nightly (about 2:10 AM Central): recounts which products stores buy
 *  together, for the cart's "Pairs well" ideas (lib/cart-ideas). */
export default async function cartIdeasPairings(container: MedusaContainer) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  try {
    await rebuildPairStats(container)
  } catch (e: any) {
    logger.warn(`[cart-ideas] nightly pairings failed: ${e?.message}`)
  }
}

export const config = {
  name: "cart-ideas-pairings",
  schedule: "10 8 * * *",
}
