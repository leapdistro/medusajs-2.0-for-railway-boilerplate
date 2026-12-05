import { ChangeActionType, Modules, OrderEditWorkflowEvents } from "@medusajs/framework/utils"
import { createStep, createWorkflow, StepResponse, transform, WorkflowResponse } from "@medusajs/framework/workflows-sdk"
import {
  acquireLockStep,
  confirmOrderEditRequestValidationStep,
  createOrUpdateOrderPaymentCollectionWorkflow,
  emitEventStep,
  previewOrderChangeStep,
  releaseLockStep,
  useQueryGraphStep,
} from "@medusajs/medusa/core-flows"

/**
 * Confirms a price-only order edit (Edit Line Prices) without touching stock.
 *
 * Medusa's confirmOrderEditRequestWorkflow (2.13.6, unchanged in 2.23.2)
 * deletes the edited line's reservation and reserves "quantity − fulfilled"
 * again, but reads the fulfilled count from the item, where it isn't (it
 * lives on item.detail), so it always reserves the full quantity. On a
 * fulfilled order that leaves a reservation nothing ever clears: the stock
 * shows short or sold out (found 2026-12-04: 18 such reservations from price
 * edits on orders 503 / 510 / 538 / 561). When the shelf is empty the
 * reserve fails instead, and Medusa's rollback revives every cleared
 * reservation of that line without counting it, which pushed reserved counts
 * below zero (sold-out flower offered as 1 QP).
 *
 * A price change needs no stock work, so this is Medusa's workflow with the
 * two reservation steps left out: lock → order + this change → validate →
 * preview → confirm → payment collection → `order-edit.confirmed` (the QBO
 * sync listens) → unlock. It confirms the change by id, not "the first
 * active change", so a stuck change from an earlier failure is never picked.
 * It refuses any change that isn't ITEM_UPDATE only.
 */

type Input = { order_id: string; order_change_id: string; confirmed_by?: string }

const priceOnlyGuardStep = createStep(
  "mbs-price-edit-guard",
  async ({ orderChange }: { orderChange: any }) => {
    const actions: any[] = orderChange?.actions ?? []
    if (!actions.length || actions.some((a) => a.action !== ChangeActionType.ITEM_UPDATE)) {
      throw new Error("Only a price change can be confirmed here.")
    }
    return new StepResponse(true)
  },
)

/* Medusa's confirm-order-changes step (not exported), for one change. */
const confirmChangeStep = createStep(
  "mbs-price-edit-confirm-change",
  async (input: { order_id: string; change_id: string; status: string; confirmed_by?: string }, { container }) => {
    const orderService: any = container.resolve(Modules.ORDER)
    const confirmed = await orderService.confirmOrderChange([{ id: input.change_id, confirmed_by: input.confirmed_by }])
    return new StepResponse(confirmed, { id: input.change_id, order_id: input.order_id, status: input.status, confirmed_by: input.confirmed_by })
  },
  async (prev, { container }) => {
    if (!prev) return
    const orderService: any = container.resolve(Modules.ORDER)
    await orderService.undoLastChange(prev.order_id, prev)
  },
)

export const confirmPriceEditWorkflow = createWorkflow("mbs-confirm-price-edit", (input: Input) => {
  acquireLockStep({ key: input.order_id, timeout: 2, ttl: 10 })

  const { data: orders } = useQueryGraphStep({
    entity: "order",
    fields: ["id", "status", "version", "canceled_at"],
    filters: { id: input.order_id },
    options: { throwIfKeyNotFound: true },
  }).config({ name: "mbs-price-edit-order" })
  const { data: changes } = useQueryGraphStep({
    entity: "order_change",
    fields: [
      "id", "status",
      "actions.id", "actions.order_id", "actions.return_id", "actions.action",
      "actions.details", "actions.reference", "actions.reference_id", "actions.internal_note",
    ],
    filters: { id: input.order_change_id, order_id: input.order_id },
  }).config({ name: "mbs-price-edit-change" })

  const order = transform({ orders }, ({ orders }) => orders[0])
  const orderChange = transform({ changes }, ({ changes }) => changes[0])

  confirmOrderEditRequestValidationStep({ order, orderChange } as any)
  priceOnlyGuardStep({ orderChange })

  const orderPreview = previewOrderChangeStep(input.order_id)

  const confirmInput = transform({ input, orderChange }, ({ input, orderChange }) => ({
    order_id: input.order_id,
    change_id: input.order_change_id,
    status: orderChange.status,
    confirmed_by: input.confirmed_by,
  }))
  confirmChangeStep(confirmInput)

  createOrUpdateOrderPaymentCollectionWorkflow.runAsStep({ input: { order_id: input.order_id } })

  const eventData = transform({ input, orderChange }, ({ input, orderChange }) => ({
    order_id: input.order_id,
    actions: orderChange.actions,
  }))
  emitEventStep({ eventName: OrderEditWorkflowEvents.CONFIRMED, data: eventData })

  releaseLockStep({ key: input.order_id })
  return new WorkflowResponse(orderPreview)
})
