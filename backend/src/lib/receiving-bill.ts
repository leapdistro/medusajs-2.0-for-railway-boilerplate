import { billsByDocNumber, isQboNotFound, readBill } from "./qbo-api"

/**
 * The QuickBooks Bill a receiving is on, checked against QuickBooks.
 *
 * A receiving stores its Bill's id (`qbo_bill_id`, and `qboBillId` on each
 * line). That id can go stale: on 2026-12-18 one receiving was pushed twice,
 * 29 seconds apart, the record kept the second Bill's id, and the second
 * Bill was then deleted in QuickBooks as the duplicate. Every later step
 * that read "the receiving's Bill" (Change tier, Add lines to Bill) failed
 * on a Bill that no longer existed, while the real one sat under the same
 * bill number.
 *
 *   not-pushed  the receiving has no Bill id
 *   ok          QuickBooks has the stored Bill
 *   replaced    the stored Bill is gone and exactly one live Bill carries
 *               this receiving's invoice number: that is its Bill now
 *   gone        the stored Bill is gone and no Bill carries the number
 *   ambiguous   the stored Bill is gone and several Bills carry the number
 *
 * Anything else QuickBooks says (network, 5xx, auth) is thrown: it is not
 * evidence that the Bill is gone.
 */
export type ReceivingBill =
  | { state: "not-pushed" }
  | { state: "ok"; bill: any }
  | { state: "replaced"; bill: any; was: string }
  | { state: "gone"; was: string }
  | { state: "ambiguous"; was: string; ids: string[] }

export async function resolveReceivingBill(qbo: any, conn: any, record: { qbo_bill_id?: string | null; invoice_number?: string | null }): Promise<ReceivingBill> {
  if (!record?.qbo_bill_id) return { state: "not-pushed" }
  const was = String(record.qbo_bill_id)
  try {
    return { state: "ok", bill: await readBill(qbo, conn, was) }
  } catch (e) {
    if (!isQboNotFound(e)) throw e
  }
  const doc = String(record.invoice_number ?? "").trim()
  const others = doc ? (await billsByDocNumber(qbo, conn, doc)).filter((b) => b?.Id && String(b.Id) !== was) : []
  if (others.length === 1) return { state: "replaced", bill: others[0], was }
  if (others.length === 0) return { state: "gone", was }
  return { state: "ambiguous", was, ids: others.map((b) => String(b.Id)) }
}

/**
 * Point a receiving at another Bill (`to`), or at none (`to` = null: the
 * receiving then reads as not pushed, so it can be pushed again). Lines
 * stamped with the old Bill follow. Returns how to put it back.
 */
export async function repointReceivingBill(history: any, recordId: string, from: string, to: string | null): Promise<() => Promise<void>> {
  const fresh = await history.retrieveReceivingRecord(recordId)
  const before = { qbo_bill_id: fresh.qbo_bill_id ?? null, qbo_pushed_at: fresh.qbo_pushed_at ?? null, line_results: fresh.line_results ?? [] }
  const line_results = ((fresh.line_results ?? []) as any[]).map((l) => {
    if (String(l?.qboBillId ?? "") !== from) return l
    if (to) return { ...l, qboBillId: to }
    const { qboBillId: _gone, ...rest } = l
    return rest
  })
  await history.updateReceivingRecords({ id: recordId, qbo_bill_id: to, line_results, ...(to ? {} : { qbo_pushed_at: null }) })
  return async () => { await history.updateReceivingRecords({ id: recordId, ...before }) }
}
