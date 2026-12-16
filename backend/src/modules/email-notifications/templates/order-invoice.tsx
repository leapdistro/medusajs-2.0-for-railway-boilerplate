import { Hr } from '@react-email/components'
import { Base, Headline, P } from './base'
import { KvLine } from './order-received'

export const ORDER_INVOICE = 'order-invoice'

/**
 * "Email Invoice" from the admin order page (owner, 2026-12-16: "need a way
 * to email invoice if customers ask"). The invoice itself is the attached
 * PDF, the same one as Print Invoice and the buyer's My Account download.
 */
export type OrderInvoiceProps = {
  displayId: string
  contactName: string
  invoiceNumber: string
  totalFormatted: string
  contactEmail: string
  contactPhone?: string
  preview?: string
}

export const isOrderInvoiceData = (d: any): d is OrderInvoiceProps =>
  typeof d?.displayId === 'string' &&
  typeof d?.contactName === 'string' &&
  typeof d?.invoiceNumber === 'string' &&
  typeof d?.totalFormatted === 'string' &&
  typeof d?.contactEmail === 'string'

export const OrderInvoiceTemplate = (p: OrderInvoiceProps) => {
  const firstName = p.contactName.split(' ')[0] || p.contactName
  return (
    <Base preview={p.preview ?? `Invoice ${p.invoiceNumber} for Order #${p.displayId}`}>
      <Headline>Your <span style={{ backgroundColor: '#FFE6B8', padding: '0 4px' }}>invoice.</span></Headline>
      <P>Hi {firstName}, here&rsquo;s the invoice for Order #{p.displayId}. It&rsquo;s attached as a PDF.</P>

      <KvLine label="Invoice" value={p.invoiceNumber} />
      <KvLine label="Order" value={`#${p.displayId}`} />
      <KvLine label="Total" value={p.totalFormatted} />

      <Hr style={{ border: 0, borderTop: '1px solid #DDD7C4', margin: '24px 0' }} />
      <P muted>
        Questions? Reach out at <strong>{p.contactEmail}</strong>{p.contactPhone ? <> · {p.contactPhone}</> : null}.
      </P>
    </Base>
  )
}

OrderInvoiceTemplate.PreviewProps = {
  displayId: '612',
  contactName: 'Jordan Lee',
  invoiceNumber: 'MBS-612',
  totalFormatted: '$1,840.00',
  contactEmail: 'wholesale@hempmbs.com',
  contactPhone: '(555) 123-4567',
} as OrderInvoiceProps

export default OrderInvoiceTemplate
